// 上下文记忆与陪伴记忆运行态编排服务（R5-3）。
//
// 职责：
//   - 召回索引缓存、检索行拼装与检索审计记录
//   - 情节摘要生成（journal + recentMessages 去重、长期记忆合并、跨会话共享偏好合并）
//   - 定时扫描 contextSweep（繁忙让路、公平候选排序、多段追赶、积压采样）
//   - 群名/昵称缓存刷新、DSH 会话体积缓存、陪伴记忆初始化与一次性历史回填
import fs from 'node:fs';
import path from 'node:path';
import {
  buildMemoryIndex,
  searchMemory,
  formatRecallResults
} from './memory-retrieval.js';
import {
  DEFAULT_CONTEXT_MEMORY,
  loadEpisodes,
  appendEpisode,
  loadContextMessages,
  journalStats,
  appendRecallAudit,
  appendBacklogSample,
  loadLongTermMemory,
  mergeEpisodeToMemory,
  contextStats,
  shouldMakeEpisode,
  summarizeEpisodeBatch,
  episodeCursor,
  episodeMessageKey,
  isEpisodeMessagePending,
  advanceEpisodeCursor,
  createSummarizer
} from './context-memory.js';
import { createCompanionMemory, COMPANION_EXTRACT_SYSTEM } from './companion-memory.js';
import { normalizeGapNoticeConfig } from './session-gap.js';
import { createJsonStore } from './state/store.js';

export const CONTEXT_RECALL_BUDGET_CHARS = 620;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USAGE_DISABLED = new Error('会话已停用');

export function createContextService({
  cfg,
  stateDir,
  state,
  socialV2,
  runtimeState,
  getBot,
  sharedMemoryApi,
  tokenFuse,
  getSocialV2State,
  isConversationBusyV2,
  isUsageDisabled = () => false,
  recordSummarizerUsage = () => {},
  redactSensitiveText = (s) => String(s ?? ''),
  appendActivity = () => {},
  withTimeout = (p) => p,
  createSummarizerFn = createSummarizer,
  sleep = defaultSleep,
  log = () => {},
  now = Date.now
} = {}) {
  const STATE_DIR = path.resolve(String(stateDir || path.join(process.cwd(), 'state')));
  const { normalizeSharedMemoryConfig, mergeEpisodeToSharedMemory } = sharedMemoryApi;

  let contextSummarizer = null;
  let companionSummarizer = null;
  let contextSweepRunning = false;
  let contextNameRefresh = null;
  const episodeInFlight = new Set();
  const contextMetrics = new Map();
  const sessionContextTokens = new Map();
  const contextPendingCache = new Map();
  const sessionSizeCache = new Map();
  const recallIndexCache = new Map();
  const CONTEXT_NAME_TTL_MS = 5 * 60 * 1000;
  // 群名历史档案（state/group-names.json）：记录曾加入过的群名，退群后 OneBot get_group_list
  // 不再返回该群，控制台仍可展示「原群名（已退出）」而非裸 group:<id>。
  const groupNamesStore = createJsonStore({
    file: path.join(STATE_DIR, 'group-names.json'),
    version: 1,
    defaults: () => ({ groups: {} }),
    reloadOnMtime: true,
    log
  });

  function loadArchivedGroupNames() {
    const map = new Map();
    try {
      const data = groupNamesStore.read();
      const entries = data && typeof data.groups === 'object' && data.groups ? data.groups : {};
      for (const [gid, raw] of Object.entries(entries)) {
        const id = String(gid || '').trim();
        const name = String(typeof raw === 'string' ? raw : (raw?.name ?? '')).trim();
        if (id && name) map.set(id, name);
      }
    } catch { /* 读档失败不影响实时群名 */ }
    return map;
  }

  function persistGroupNames(liveGroups) {
    if (!liveGroups || !liveGroups.size) return;
    try {
      const cur = groupNamesStore.read();
      const existing = cur && typeof cur.groups === 'object' && cur.groups ? cur.groups : {};
      let changed = false;
      for (const [gid, name] of liveGroups) {
        const prev = existing[gid];
        const prevName = String(typeof prev === 'string' ? prev : (prev?.name ?? '')).trim();
        if (prevName !== name) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      const ts = now();
      groupNamesStore.update((draft) => {
        if (!draft.groups || typeof draft.groups !== 'object') draft.groups = {};
        for (const [gid, name] of liveGroups) {
          const prev = draft.groups[gid];
          const prevName = String(typeof prev === 'string' ? prev : (prev?.name ?? '')).trim();
          if (prevName !== name) {
            draft.groups[gid] = { name, updatedAt: ts };
          }
        }
      });
    } catch (error) {
      log(`[上下文] 持久化群名历史失败：${error?.message ?? error}`);
    }
  }

  if (runtimeState?.context?.nameCache) {
    runtimeState.context.nameCache.historicalGroups = loadArchivedGroupNames();
    if (typeof runtimeState.context.nameCache.groupListLoaded !== 'boolean') {
      runtimeState.context.nameCache.groupListLoaded = false;
    }
  }

  function contextCfg() {
    return { ...DEFAULT_CONTEXT_MEMORY, ...(cfg.socialV2?.contextMemory || {}) };
  }

  function sharedCfg() {
    return normalizeSharedMemoryConfig(cfg.socialV2?.sharedMemory || {});
  }

  function gapNoticeCfg() {
    return normalizeGapNoticeConfig(cfg.socialV2?.gapNotice || {});
  }

  async function refreshContextNames(force = false) {
    if (!force && now() - runtimeState.context.nameCache.at < CONTEXT_NAME_TTL_MS) {
      return runtimeState.context.nameCache;
    }
    if (contextNameRefresh) return contextNameRefresh;
    const bot = getBot?.();
    if (!bot) return runtimeState.context.nameCache;
    contextNameRefresh = (async () => {
      const prevCache = runtimeState.context.nameCache;
      const next = {
        groups: new Map(prevCache.groups),
        historicalGroups: loadArchivedGroupNames(),
        groupListLoaded: Boolean(prevCache.groupListLoaded),
        privates: new Map(prevCache.privates),
        at: now()
      };
      try {
        const list = await withTimeout(bot.getGroupList({ noCache: true }), 8000, '获取群列表');
        const rows = Array.isArray(list) ? list : (Array.isArray(list?.data) ? list.data : null);
        if (rows) {
          // 拿到完整在群列表时用新 Map 替换，确保刚退出的群立刻移出在群集合并标「已退出」。
          const liveGroups = new Map();
          for (const g of rows) {
            const gid = String(g?.group_id ?? '').trim();
            if (!gid) continue;
            const name = String(g?.group_name ?? g?.group_remark ?? '').trim();
            if (name) {
              liveGroups.set(gid, name);
              next.historicalGroups.set(gid, name);
            }
          }
          next.groups = liveGroups;
          next.groupListLoaded = true;
          persistGroupNames(liveGroups);
        }
      } catch (error) {
        log(`[上下文] 获取群名失败（继续用旧缓存）：${error?.message ?? error}`);
      }
      try {
        const list = await withTimeout(bot.getFriendList(), 8000, '获取好友列表');
        for (const f of (Array.isArray(list) ? list : [])) {
          const uid = String(f?.user_id ?? '').trim();
          if (!uid) continue;
          const name = String(f?.nickname ?? f?.remark ?? '').trim();
          if (name) next.privates.set(uid, name);
        }
      } catch (error) {
        log(`[上下文] 获取QQ昵称失败（继续用旧缓存）：${error?.message ?? error}`);
      }
      const extraPrivateIds = [
        ...(Array.isArray(cfg.allow?.private) ? cfg.allow.private : []),
        ...(Array.isArray(cfg.deny?.private) ? cfg.deny.private : []),
        cfg.ownerQQ
      ].map((x) => String(x ?? '').trim()).filter(Boolean);
      const missing = [...new Set([
        ...[...socialV2.conversations.keys()]
          .filter((k) => k.startsWith('private:'))
          .map((k) => k.slice('private:'.length)),
        ...Object.keys(state.sessions ?? {})
          .filter((k) => k.startsWith('private:'))
          .map((k) => k.slice('private:'.length)),
        ...extraPrivateIds
      ])].filter((uid) => uid && !next.privates.has(uid));
      if (missing.length && typeof bot.getStrangerInfo === 'function') {
        await Promise.all(missing.map(async (uid) => {
          try {
            const info = await withTimeout(bot.getStrangerInfo(uid), 3000, `查QQ资料 ${uid}`);
            const name = String(info?.nickname ?? info?.remark ?? '').trim();
            if (name) next.privates.set(uid, name);
          } catch {}
        }));
      }
      runtimeState.context.nameCache = next;
      contextNameRefresh = null;
      return runtimeState.context.nameCache;
    })().catch((error) => {
      contextNameRefresh = null;
      log(`[上下文] 名称缓存刷新失败：${error?.message ?? error}`);
      return runtimeState.context.nameCache;
    });
    return contextNameRefresh;
  }

  function contextDisplayName(key) {
    const idx = String(key ?? '').indexOf(':');
    if (idx <= 0) return '';
    const kind = key.slice(0, idx);
    const id = key.slice(idx + 1);
    const cache = runtimeState.context.nameCache;
    if (kind === 'group') {
      const liveName = String(cache.groups?.get(id) || '').trim();
      if (liveName) return liveName;
      const histName = String(
        cache.historicalGroups?.get(id)
        || loadArchivedGroupNames().get(id)
        || ''
      ).trim();
      if (!histName) return '';
      return cache.groupListLoaded ? `${histName}（已退出）` : histName;
    }
    return String(cache.privates?.get(id) || '');
  }

  function getRecallIndexV2(key) {
    const js = journalStats(STATE_DIR, key);
    const episodes = loadEpisodes(STATE_DIR, key, Math.max(300, Number(contextCfg().episodeKeep) || 300));
    const sig = `${js.bytes}:${episodes.length}:${Number(episodes.at(-1)?.createdAt) || 0}`;
    const hit = recallIndexCache.get(key);
    if (hit && hit.sig === sig) return hit.index;
    const messages = loadContextMessages(STATE_DIR, key, { limit: 3000 });
    const index = buildMemoryIndex({ messages, episodes });
    recallIndexCache.set(key, { sig, index });
    if (recallIndexCache.size > 100) {
      const [oldest] = recallIndexCache.keys();
      if (oldest) recallIndexCache.delete(oldest);
    }
    return index;
  }

  function recallMemoryV2(key, query, opts = {}) {
    return searchMemory(getRecallIndexV2(key), query, opts);
  }

  function clearRecallIndex(key) {
    if (key) recallIndexCache.delete(key);
    else recallIndexCache.clear();
  }

  function buildRecallLineV2(key, st) {
    try {
      const unread = Array.isArray(st?.unread) ? st.unread : [];
      const current = unread.filter((m) => m && !m.isSelf).slice(-3).map((m) => String(m.text || m.plain || '').trim()).filter(Boolean);
      const pendingText = String(st?.pendingWakeMessage?.text || st?.pendingWakeMessage?.plain || '').trim();
      const query = [pendingText, ...current].filter(Boolean).join('\n').slice(0, 1200);
      if (!query) return '';
      const excludeSeqs = [
        ...unread.map((m) => Number(m?.seq)).filter(Number.isFinite),
        Number(st?.pendingWakeMessage?.seq) || 0
      ].filter(Boolean);
      const started = now();
      const results = recallMemoryV2(key, query, {
        limit: 4,
        minScore: 0.35,
        excludeSeqs
      });
      const elapsed = now() - started;
      const line = formatRecallResults(results, { budgetChars: CONTEXT_RECALL_BUDGET_CHARS });
      const m = contextMetrics.get(key) || {};
      m.lastRecallChars = line.length;
      m.lastRecallQuery = query.slice(0, 200);
      m.lastRecallSeqs = results.map((r) => r.seq).filter(Boolean);
      m.lastRecallMs = elapsed;
      m.lastRecallHits = results.length;
      m.lastRecallAt = now();
      m.recallCalls = (Number(m.recallCalls) || 0) + 1;
      m.recallHitCalls = (Number(m.recallHitCalls) || 0) + (results.length ? 1 : 0);
      m.recallMsTotal = (Number(m.recallMsTotal) || 0) + elapsed;
      contextMetrics.set(key, m);
      try {
        appendRecallAudit(STATE_DIR, key, {
          at: now(),
          query: query.slice(0, 200),
          ms: elapsed,
          hits: results.length,
          chars: line.length,
          results: results.map((r) => ({
            kind: r.kind,
            seq: r.seq,
            time: r.time,
            sender: r.sender,
            text: String(r.text || '').slice(0, 160),
            score: r.score
          }))
        }, contextCfg().recallAuditKeep);
      } catch (error) {
        log(`[上下文] 写检索审计失败：${error?.message ?? error}`);
      }
      if (!line) return '';
      return `${line}\n\n`;
    } catch (error) {
      log(`[上下文] 检索记忆失败：${error?.message ?? error}`);
      return '';
    }
  }

  function ensureContextSummarizer() {
    if (contextSummarizer) return contextSummarizer;
    const c = contextCfg();
    if (c.enabled === false) return null;
    contextSummarizer = createSummarizerFn({
      baseUrl: c.gatewayUrl,
      apiKey: c.apiKey || process.env.LOCAL_MODEL_API_KEY || '',
      model: c.model,
      timeoutMs: c.timeoutMs,
      log,
      onAttempt: (usage, meta) => recordSummarizerUsage(meta?.key, usage, 'episode')
    });
    return contextSummarizer;
  }

  function countContextPendingV2(key, st, lastSeq, lastAt, keys = []) {
    const seq = Number(lastSeq) || 0;
    const at = Number(lastAt) || 0;
    const boundary = JSON.stringify(keys);
    const js = journalStats(STATE_DIR, key);
    const hit = contextPendingCache.get(key);
    if (hit && hit.lastSeq === seq && hit.lastAt === at && hit.boundary === boundary && hit.journalBytes === js.bytes
        && now() - hit.at < 10000) return hit.count;
    const j = loadContextMessages(STATE_DIR, key, {
      afterSeq: seq,
      afterTime: keys.length ? at - 1 : at,
      limit: 0
    });
    const cursor = { seq, time: at, keys };
    const set = new Set();
    for (const m of [...(st.recentMessages || []), ...j]) {
      if (isEpisodeMessagePending(m, cursor)) set.add(episodeMessageKey(m));
    }
    const count = set.size;
    contextPendingCache.set(key, { lastSeq: seq, lastAt: at, boundary, journalBytes: js.bytes, at: now(), count });
    return count;
  }

  async function makeEpisodeNow(key, { force = false, manual = false } = {}) {
    const blocked = () => manual !== true && isUsageDisabled(key);
    const stopped = { ok: false, skipped: 'usage-disabled', error: USAGE_DISABLED.message };
    if (blocked()) return stopped;
    const c = contextCfg();
    if (c.enabled === false) return { ok: false, error: '上下文记忆未启用' };
    if (!/^(group|private):\d+$/.test(String(key || ''))) return { ok: false, error: 'key 非法' };
    const st = getSocialV2State(key);
    const eps = loadEpisodes(STATE_DIR, key, 3);
    const last = eps[eps.length - 1] || null;
    const cursor = episodeCursor(last);
    const journalPending = loadContextMessages(STATE_DIR, key, {
      afterSeq: cursor.seq,
      afterTime: cursor.keys.length ? cursor.time - 1 : cursor.time,
      limit: 0
    });
    const dedupe = (arr) => {
      const map = new Map();
      for (const m of arr) {
        if (!m) continue;
        const k = episodeMessageKey(m);
        const existing = map.get(k);
        if (!existing) map.set(k, m);
        else if (!existing.userId && m.userId) map.set(k, { ...existing, userId: m.userId });
      }
      return [...map.values()].sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
    };
    const pending = dedupe([...(st.recentMessages || []), ...journalPending].filter((m) => isEpisodeMessagePending(m, cursor)));
    let check = shouldMakeEpisode({ messages: pending, lastEpisode: last, cfg: c });
    let replay = false;
    if (!check.yes && force) {
      check = shouldMakeEpisode({ messages: pending, lastEpisode: last, continueBatch: true, cfg: c });
      if (check.yes) check.reason = 'manual';
      else replay = true;
    }
    if (replay) {
      const journalAll = loadContextMessages(STATE_DIR, key, { limit: Math.max(10, (Number(c.episodeInputLimit) || 60) * 2) });
      const all = dedupe([...(st.recentMessages || []).slice(-Math.max(10, (Number(c.episodeInputLimit) || 60) * 2)), ...journalAll])
        .slice(-Math.max(5, Number(c.episodeInputLimit) || 60));
      if (all.length < 3) return { ok: false, error: '消息太少（<3 条）' };
      check = { yes: true, reason: 'manual', messages: all };
    }
    if (!check.yes) return { ok: false, error: check.reason || 'not-enough', pending: check.pendingCount || 0 };
    if (episodeInFlight.has(key)) return { ok: false, error: '正在生成中' };
    const summarizer = ensureContextSummarizer();
    if (!summarizer) return { ok: false, error: '摘要器不可用' };
    episodeInFlight.add(key);
    const started = now();
    try {
      const result = await summarizeEpisodeBatch({
        messages: check.messages,
        previousEpisode: last,
        maxChars: c.promptMaxChars,
        summarize: async (prompt) => {
          if (blocked()) throw USAGE_DISABLED;
          const output = await summarizer(prompt, { key });
          if (blocked()) throw USAGE_DISABLED;
          return output;
        },
        redact: redactSensitiveText,
        onInvalid: () => recordSummarizerUsage(key, { status: 'invalid-output' }, 'episode'),
        onRetry: (length) => log(`[上下文] ${key} 摘要 JSON 解析失败（${length} 字），用短窗口重试`)
      });
      if (blocked()) return stopped;
      if (result.error) {
        const m = contextMetrics.get(key) || {};
        m.lastEpisodeError = result.error;
        contextMetrics.set(key, m);
        log(`[上下文] ${key} ${result.error}`);
        return { ok: false, error: result.error };
      }
      const covered = result.messages;
      const inbound = covered.filter((m) => !m.isSelf && Number(m.seq) > 0);
      const remaining = replay ? [] : [...check.messages.slice(covered.length), ...check.remaining];
      const next = replay ? cursor : advanceEpisodeCursor(last, covered, remaining);
      const ep = {
        ...result.episode,
        fromSeq: Number(inbound[0]?.seq) || 0,
        toSeq: Number(inbound.at(-1)?.seq) || 0,
        startAt: Number(covered[0]?.time) || 0,
        endAt: Math.max(...covered.map((m) => Number(m.time) || 0)),
        cursorSeq: next.seq,
        cursorTime: next.time,
        cursorKeys: next.keys,
        morePending: replay ? last?.morePending === true : remaining.length > 0,
        messageCount: covered.length,
        createdAt: now(),
        source: 'auto'
      };
      appendEpisode(STATE_DIR, key, ep, c.episodeKeep);
      let mergedMemory = null;
      try {
        mergedMemory = mergeEpisodeToMemory(STATE_DIR, key, ep, {
          keepPeople: c.longTermKeepPeople,
          keepFacts: c.longTermKeepFacts,
          keepThreads: c.longTermKeepThreads
        });
      } catch (error) {
        log(`[上下文] ${key} 长期记忆合并失败：${error?.message ?? error}`);
      }
      try {
        const sharedResult = mergeEpisodeToSharedMemory(STATE_DIR, {
          key,
          episode: ep,
          messages: covered,
          localMemory: mergedMemory,
          cfg: sharedCfg(),
          now: ep.createdAt
        });
        if (sharedResult?.changed) {
          log(`[共享记忆] ${key} 更新：人物 ${sharedResult.people} / 偏好 ${sharedResult.traits}`);
        }
      } catch (error) {
        log(`[共享记忆] ${key} 更新失败（不影响情节记忆）：${error?.message ?? error}`);
      }
      const m = contextMetrics.get(key) || {};
      m.lastEpisodeAt = ep.createdAt;
      m.lastEpisodeSummary = ep.summary;
      m.lastEpisodeError = '';
      contextMetrics.set(key, m);
      log(`[上下文] ${key} 生成情节摘要（${check.reason}，${ep.messageCount} 条，${now() - started}ms）`);
      appendActivity(`${key} [上下文] 情节摘要：${String(ep.summary).slice(0, 40)}`);
      return { ok: true, episode: ep };
    } catch (error) {
      if (error === USAGE_DISABLED || blocked()) return stopped;
      const msg = String(error?.message ?? error);
      const m = contextMetrics.get(key) || {};
      m.lastEpisodeError = msg.slice(0, 200);
      contextMetrics.set(key, m);
      log(`[上下文] ${key} 生成情节摘要失败：${msg}`);
      return { ok: false, error: msg };
    } finally {
      episodeInFlight.delete(key);
    }
  }

  function contextBacklogSnapshot() {
    let pending = 0;
    let episodes = 0;
    let conversations = 0;
    for (const [key, st] of socialV2.conversations.entries()) {
      if (!/^(group|private):\d+$/.test(key)) continue;
      const stats = contextStats(STATE_DIR, key);
      pending += Number(countContextPendingV2(
        key, st, Number(stats.lastEpisodeSeq) || 0, Number(stats.lastEpisodeEndAt) || 0, stats.episodeCursorKeys
      )) || 0;
      episodes += Number(stats.episodes) || 0;
      conversations += 1;
    }
    return { at: now(), pending, episodes, conversations };
  }

  async function contextSweep() {
    log('[上下文] 自动扫描触发');
    try { tokenFuse?.sweep?.(); } catch (error) { log(`[Token熔断] 定时落盘失败：${error?.message ?? error}`); }
    if (contextSweepRunning) {
      log('[上下文] 扫描跳过：上一轮仍在运行');
      return { skipped: 'running' };
    }
    const c = contextCfg();
    if (c.enabled === false) return { skipped: 'disabled' };
    for (const [key, st] of socialV2.conversations) {
      if (!isUsageDisabled(key) && isConversationBusyV2(key, st)) {
        log('[上下文] 扫描让路：有会话正在生成回复');
        return { skipped: 'busy' };
      }
    }
    contextSweepRunning = true;
    try {
      const cur = now();
      const maxRun = Math.max(1, Number(c.sweepMaxPerRun) || 6);
      const activeMs = Math.max(0, Number(c.sweepActiveWithinMs) || 0);
      const candidates = [];
      for (const [key, st] of socialV2.conversations.entries()) {
        if (!/^(group|private):\d+$/.test(key) || isUsageDisabled(key)) continue;
        if (activeMs && (Number(st.lastIncomingAt) || 0) < cur - activeMs) continue;
        const stats = contextStats(STATE_DIR, key);
        const lastSeq = Number(stats.lastEpisodeSeq) || 0;
        const pending = countContextPendingV2(key, st, lastSeq, Number(stats.lastEpisodeEndAt) || 0, stats.episodeCursorKeys);
        if (!pending) continue;
        const every = Math.max(1, Number(c.episodeEveryMessages) || 40);
        const idleMin = Math.max(1, Number(c.episodeIdleMinMessages) || 15);
        const idleMs = Math.max(0, Number(c.episodeIdleMs) || 20 * 60 * 1000);
        const idleReady = pending >= idleMin
          && (Number(st.lastIncomingAt) || 0) > 0
          && cur - Number(st.lastIncomingAt) >= idleMs;
        if (pending < every && !idleReady && !stats.episodeContinuation) continue;
        candidates.push({
          key,
          pending,
          lastEpisodeAt: Number(stats.lastEpisodeAt) || 0,
          lastIncomingAt: Number(st.lastIncomingAt) || 0
        });
      }
      const keys = candidates
        .sort((a, b) => (a.lastEpisodeAt - b.lastEpisodeAt)
          || (b.pending - a.pending)
          || (b.lastIncomingAt - a.lastIncomingAt))
        .slice(0, maxRun)
        .map((x) => x.key);
      const chunksPerKey = Math.max(1, Math.min(10, Number(c.sweepChunksPerKey) || 2));
      const maxEpisodes = Math.max(1, Math.min(40, Number(c.sweepMaxEpisodesPerRun) || 12));
      let made = 0;
      log(`[上下文] 扫描：候选 ${candidates.length} 个，本轮处理 ${keys.length} 个（${keys.join('、') || '无'}），每会话最多 ${chunksPerKey} 段/总 ${maxEpisodes} 段`);
      for (const key of keys) {
        for (let i = 0; i < chunksPerKey && made < maxEpisodes; i += 1) {
          const r = await makeEpisodeNow(key);
          if (!r?.ok) break;
          made += 1;
          await sleep(150);
        }
        if (made >= maxEpisodes) break;
        await sleep(300);
      }
      try {
        const snap = contextBacklogSnapshot();
        appendBacklogSample(STATE_DIR, snap, c.backlogHistoryKeep);
        log(`[上下文] 扫描完成：本轮生成 ${made} 条情节；积压快照 ${snap.pending} 条 / ${snap.conversations} 个会话`);
      } catch (error) {
        log(`[上下文] 积压快照失败：${error?.message ?? error}`);
        log(`[上下文] 扫描完成：本轮生成 ${made} 条情节`);
      }
      return { made, keys };
    } catch (error) {
      log(`[上下文] 扫描失败：${error?.message ?? error}`);
      return { error: String(error?.message ?? error) };
    } finally {
      contextSweepRunning = false;
    }
  }

  function sessionFileBytes(sessionId) {
    if (!sessionId) return 0;
    const hit = sessionSizeCache.get(sessionId);
    if (hit && now() - hit.at < 60000) return hit.bytes;
    let bytes = 0;
    try {
      const root = path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', 'sessions');
      for (const proj of fs.readdirSync(root)) {
        try {
          const p = path.join(root, proj, sessionId, 'session.jsonl.zstd');
          bytes = fs.statSync(p).size;
          if (bytes) break;
        } catch {}
      }
    } catch {}
    sessionSizeCache.set(sessionId, { bytes, at: now() });
    return bytes;
  }

  function companionSummarize(prompt, meta = {}) {
    const cm = cfg.socialV2?.companionMemory || {};
    const c = contextCfg();
    if (!companionSummarizer) {
      companionSummarizer = createSummarizerFn({
        baseUrl: cm.gatewayUrl || c.gatewayUrl,
        apiKey: cm.apiKey || c.apiKey || process.env.LOCAL_MODEL_API_KEY || '',
        model: cm.model || c.model,
        timeoutMs: cm.timeoutMs || c.timeoutMs,
        systemPrompt: COMPANION_EXTRACT_SYSTEM,
        maxTokens: Math.max(600, Number(cm.maxTokens) || 1600),
        log,
        onAttempt: (usage, usageMeta) => recordSummarizerUsage(usageMeta?.key, usage, 'companion')
      });
    }
    return companionSummarizer(prompt, meta);
  }

  const companionMemory = createCompanionMemory({
    stateDir: STATE_DIR,
    getConfig: () => cfg.socialV2?.companionMemory || {},
    loadMessages: (key, afterSeq) => loadContextMessages(STATE_DIR, key, { afterSeq, limit: 0 }),
    summarize: companionSummarize,
    isUsageDisabled,
    onInvalid: (key) => recordSummarizerUsage(key, { status: 'invalid-output' }, 'companion'),
    getOwnerQQ: () => cfg.ownerQQ,
    log,
    now
  });

  function backfillCompanionMemory() {
    try {
      const keys = new Set([
        ...Object.keys(state.sessions || {}),
        ...(socialV2.conversations?.keys?.() || [])
      ]);
      let added = 0;
      for (const key of keys) {
        if (!/^(group|private):\d+$/.test(key)) continue;
        const result = companionMemory.backfillFromLongTerm(key, loadLongTermMemory(STATE_DIR, key));
        added += Number(result?.added) || 0;
      }
      if (added) log(`[陪伴记忆] 历史回填完成：${added} 条`);
      return added;
    } catch (error) {
      log(`[陪伴记忆] 历史回填失败：${error?.message ?? error}`);
      return 0;
    }
  }

  return {
    contextMetrics,
    sessionContextTokens,
    contextCfg,
    sharedCfg,
    gapNoticeCfg,
    refreshContextNames,
    contextDisplayName,
    getRecallIndexV2,
    recallMemoryV2,
    clearRecallIndex,
    buildRecallLineV2,
    ensureContextSummarizer,
    countContextPendingV2,
    makeEpisodeNow,
    contextBacklogSnapshot,
    contextSweep,
    sessionFileBytes,
    companionMemory,
    backfillCompanionMemory
  };
}
