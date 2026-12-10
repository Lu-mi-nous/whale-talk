// 群聊黑话采集、候选库与 DSH 词义研究。
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DEFAULTS } from './config-defaults.js';
import { createSummarizer, DEFAULT_CONTEXT_MEMORY } from './context-memory.js';
import { createJsonStore } from './state/store.js';

const ROLE_CONTROL_RE = /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/;

export function createSlangExtractor({ cfg, recordUsage = () => {}, log = () => {} } = {}) {
  return (prompt, key) => {
    const settings = cfg?.socialV2?.contextMemory || DEFAULT_CONTEXT_MEMORY;
    const ask = createSummarizer({
      baseUrl: settings.gatewayUrl,
      apiKey: settings.apiKey || process.env.LOCAL_MODEL_API_KEY || '',
      model: settings.model,
      timeoutMs: Math.min(60000, Number(settings.timeoutMs) || 60000),
      systemPrompt: '从给定的群聊语料中识别黑话候选。',
      maxTokens: 1800,
      onAttempt: (usage) => recordUsage(key, usage),
      log
    });
    return ask(prompt);
  };
}

export function createSlangService({
  slangApi,
  cfg,
  stateDir,
  slangFile,
  slangSessionFile,
  runtimeState,
  api,
  unwrap,
  log = () => {},
  now = Date.now,
  isUsageDisabled = () => false,
  recordExtractionUsage = () => {},
  extractCandidates = createSlangExtractor({ cfg, recordUsage: recordExtractionUsage, log })
} = {}) {
  const STATE_DIR = path.resolve(String(stateDir || path.join(process.cwd(), 'state')));
  const SLANG_FILE = slangFile || path.join(STATE_DIR, 'slang.json');
  const SLANG_SESSION_FILE = slangSessionFile || path.join(STATE_DIR, 'slang-session.json');

  const {
    loadSlang,
    saveSlang,
    upsertSlangEntry,
    buildSlangContext,
    buildExtractionPrompt,
    buildResearchPrompt,
    parseExtractionJson,
    parseResearchJson,
    SLANG_STATUS
  } = slangApi;

  runtimeState.slang.entries = loadSlang(SLANG_FILE);

  const slangWindows = new Map();
  const slangExtractionCooldowns = new Map();
  const extractionTasks = new Map();
  const extractionRetries = new WeakMap();
  let extractionChain = Promise.resolve();
  const slangSubmitTimes = new Map();
  const slangResearchingIds = new Set();
  const learnerSessions = new Set();
  const learnerCollectors = new Map();
  const learnerWaiters = new Map();
  const slangSessionStore = createJsonStore({
    file: SLANG_SESSION_FILE,
    version: 1,
    defaults: () => ({ sessionId: null }),
    log
  });
  let slangLearnerSessionId = null;
  let slangTaskChain = Promise.resolve();

  function saveSlangStore() {
    try {
      saveSlang(SLANG_FILE, runtimeState.slang.entries);
    } catch (error) {
      log('保存黑话库失败:', error?.message ?? error);
    }
  }

  function queueSlangTask(fn) {
    slangTaskChain = slangTaskChain.then(fn).catch((error) => log('黑话学习任务异常:', error?.message ?? error));
    return slangTaskChain;
  }

  async function ensureSlangLearnerSession() {
    if (slangLearnerSessionId) {
      learnerSessions.add(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    const saved = slangSessionStore.read();
    if (saved?.sessionId) {
      slangLearnerSessionId = String(saved.sessionId);
      learnerSessions.add(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    const dir = path.join(STATE_DIR, 'slang-agent');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'slang workspace.create');
    const workspaceTitle = cfg.slang?.workspaceTitle || 'QQ 黑话学习';
    if (wsValue.created && workspaceTitle) {
      try { await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: workspaceTitle }); } catch {}
    }
    const params = { workspaceId: wsValue.workspace.workspaceId };
    const preset = cfg.slang?.learnerPreset || cfg.agentPreset || undefined;
    if (preset) params.agentPreset = preset;
    const value = unwrap(await api.sessions.create(params), 'slang session.create');
    slangLearnerSessionId = value.sessionId;
    learnerSessions.add(slangLearnerSessionId);
    slangSessionStore.write({ sessionId: slangLearnerSessionId });
    log(`黑话学习会话已创建：${slangLearnerSessionId}`);
    return slangLearnerSessionId;
  }

  function invalidateSlangLearnerSession() {
    const oldId = slangLearnerSessionId;
    slangLearnerSessionId = null;
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) {
      learnerSessions.delete(oldId);
    }
    try { fs.unlinkSync(SLANG_SESSION_FILE); } catch {}
    slangSessionStore.clearCache();
  }

  function waitLearnerTurn(sessionId, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const arr = learnerWaiters.get(sessionId) ?? [];
        const idx = arr.findIndex((w) => w.timer === timer);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) learnerWaiters.delete(sessionId);
        reject(new Error(`等待学习会话 turn 超时(${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();
      const waiter = { resolve, reject, timer };
      const arr = learnerWaiters.get(sessionId) ?? [];
      arr.push(waiter);
      learnerWaiters.set(sessionId, arr);
    });
  }

  async function runSlangResearch(candidates, { key } = {}) {
    if (!candidates?.length || (key && isUsageDisabled(key))) return;
    if (!slangApi.available() || cfg.slang?.enabled === false) return;
    if (!runtimeState.mode.dshReady) return;
    const targets = candidates.filter((e) => e && !slangResearchingIds.has(e.id));
    if (!targets.length) return;
    for (const e of targets) slangResearchingIds.add(e.id);
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      for (const e of targets) slangResearchingIds.delete(e.id);
      log('黑话研究会话创建失败:', error?.message ?? error);
      return;
    }
    const promptText = buildResearchPrompt(targets);
    if (!promptText || !slangApi.available() || (key && isUsageDisabled(key))) {
      for (const e of targets) slangResearchingIds.delete(e.id);
      return;
    }
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        log(`黑话研究被拒: ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      if (key && isUsageDisabled(key)) return;
      const results = parseResearchJson(output);
      for (const r of results) {
        const entry = runtimeState.slang.entries.find((e) => e.content === r.content);
        if (!entry) continue;
        if (r.confirmed !== true) {
          log(`黑话研究：${r.content} 未确认，保留候选待后续研究`);
          continue;
        }
        if (r.meaning) entry.meaning = r.meaning;
        if (r.usage) entry.usage = r.usage;
        if (r.example) entry.example = r.example;
        if (r.risk) entry.risk = r.risk;
        if (Array.isArray(r.sources) && r.sources.length) {
          entry.sources = r.sources.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 10);
        }
        entry.lastInferenceCount = entry.count;
        entry.updatedAt = new Date(now()).toISOString();
      }
      saveSlangStore();
      log(`黑话研究：已更新 ${results.length} 条候选解释`);
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log('黑话研究失败:', error?.message ?? error);
    } finally {
      for (const e of targets) slangResearchingIds.delete(e.id);
    }
  }

  function canExtractSlang(key) {
    return !isUsageDisabled(key) && slangApi.available() && cfg.slang?.enabled !== false;
  }

  function extractionBatchSize() {
    return Math.min(30, Math.max(1, Math.round(Number(cfg.slang?.extractMinMessages) || CONFIG_DEFAULTS.slang.extractMinMessages)));
  }

  async function extractSlangBatch(key, window) {
    if (!canExtractSlang(key) || slangWindows.get(key) !== window || !window.length) return;
    const messages = window.slice(0, extractionBatchSize());
    try {
      const output = await extractCandidates(buildExtractionPrompt(messages), key);
      if (!canExtractSlang(key) || slangWindows.get(key) !== window) return;
      const items = parseExtractionJson(output, { strict: true });
      if (!items) {
        recordExtractionUsage(key, { status: 'invalid-output' });
        throw new Error('网关返回的候选词 JSON 无效');
      }

      const nextEntries = runtimeState.slang.entries.slice();
      const autoResearch = cfg.slang?.autoResearch === true;
      const thresholds = Array.isArray(cfg.slang?.inferenceThresholds)
        ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean)
        : CONFIG_DEFAULTS.slang.inferenceThresholds;
      const researchCandidates = [];
      const seen = new Set();
      let added = 0;
      let updated = 0;
      for (const item of items.slice(0, 20)) {
        if (!/^[1-9]\d*$/.test(item.source_id) || seen.has(item.content)) continue;
        const src = messages[Number(item.source_id) - 1];
        if (!src?.text.includes(item.content)) continue;
        seen.add(item.content);
        const evidence = [{ key, sender: src.sender, text: src.text, time: src.time }];
        const result = upsertSlangEntry(nextEntries, item.content, { evidence, countIncrement: 1 });
        if (result.created) added += 1; else updated += 1;
        if (autoResearch && result.entry?.status === SLANG_STATUS.CANDIDATE
          && thresholds.includes(result.entry.count) && result.entry.count > result.entry.lastInferenceCount) {
          researchCandidates.push(result.entry);
        }
      }
      if (seen.size) {
        saveSlang(SLANG_FILE, nextEntries);
        runtimeState.slang.entries = nextEntries;
      }

      // 请求期间到达的新消息仍留在队尾。先成功写库，再移走本批。
      window.splice(0, messages.length);
      if (!window.length) slangWindows.delete(key);
      extractionRetries.delete(window);
      slangExtractionCooldowns.set(key, now());
      log(`黑话提取 ${key} ${messages.length} 条，新增 ${added}，更新 ${updated}`);
      if (researchCandidates.length) {
        queueSlangTask(() => cfg.slang?.autoResearch === true && runSlangResearch(researchCandidates, { key }));
      }
    } catch (error) {
      if (!canExtractSlang(key) || slangWindows.get(key) !== window) return;
      const failures = (extractionRetries.get(window)?.failures ?? 0) + 1;
      const delay = Math.min(300000, 30000 * 2 ** Math.min(failures - 1, 4));
      extractionRetries.set(window, { failures, retryAt: now() + delay });
      log(`黑话提取失败 ${key}，本批 ${messages.length} 条保留，${delay / 1000} 秒后重试`, error?.message ?? error);
    }
  }

  // 所有群共享一个网关 worker，每群最多有一个待处理任务。
  function runSlangExtraction(key) {
    const window = slangWindows.get(key);
    if (!canExtractSlang(key) || !window?.length) return Promise.resolve();
    if (extractionTasks.has(key)) return extractionTasks.get(key);
    const task = extractionChain.then(() => extractSlangBatch(key, window)).finally(() => {
      extractionTasks.delete(key);
      maybeQueueSlangExtraction(key);
    });
    extractionChain = task.catch((error) => log('黑话提取队列失败', error?.message ?? error));
    extractionTasks.set(key, task);
    return task;
  }

  function maybeQueueSlangExtraction(key) {
    if (!canExtractSlang(key)) return;
    const messages = slangWindows.get(key);
    if (!messages?.length) return;
    const cur = now();
    if ((extractionRetries.get(messages)?.retryAt ?? 0) > cur) return;
    const wait = Math.max(1000, Number(cfg.slang?.extractMaxWaitMs) || CONFIG_DEFAULTS.slang.extractMaxWaitMs);
    const cooldown = Math.max(0, Number(cfg.slang?.extractCooldownMs) || 0);
    const last = slangExtractionCooldowns.get(key) ?? -Infinity;
    const full = messages.length >= extractionBatchSize() && cur - last >= cooldown;
    if (full || cur - messages[0].time >= wait) return runSlangExtraction(key);
  }

  function sweepSlangExtraction() {
    for (const key of slangWindows.keys()) maybeQueueSlangExtraction(key);
    return extractionChain;
  }

  function feedSlangWindow(key, sender, plainContent) {
    if (!key || !canExtractSlang(key) || typeof plainContent !== 'string') return;
    const text = plainContent.trim();
    if (!text || text.startsWith('/') || ROLE_CONTROL_RE.test(text)) return;
    if (!slangWindows.has(key)) slangWindows.set(key, []);
    slangWindows.get(key).push({ sender: String(sender || '未知'), text: text.slice(0, 200), time: now() });
    maybeQueueSlangExtraction(key);
  }

  function allowSlangSubmit(key) {
    const cur = now();
    const arr = (slangSubmitTimes.get(key) ?? []).filter((t) => cur - t < 60 * 60 * 1000);
    const recentMinute = arr.filter((t) => cur - t < 60 * 1000).length;
    if (recentMinute >= 2 || arr.length >= 10) return false;
    arr.push(cur);
    slangSubmitTimes.set(key, arr);
    return true;
  }

  function publicSlangEntry(e) {
    return {
      id: e?.id ?? '',
      content: e?.content ?? '',
      meaning: e?.meaning ?? '',
      usage: e?.usage ?? '',
      example: e?.example ?? '',
      risk: e?.risk ?? '',
      status: e?.status ?? SLANG_STATUS.CANDIDATE,
      source: e?.source ?? 'ai',
      count: Number(e?.count) || 0,
      evidence: Array.isArray(e?.evidence) ? e.evidence.slice(-5) : [],
      updatedAt: e?.updatedAt ?? ''
    };
  }

  function confirmedSlangListV2() {
    if (!slangApi.available()) return [];
    const max = Math.max(1, Math.min(30, Number(cfg.slang?.injectMax) || 8));
    return runtimeState.slang.entries
      .filter((e) => e.status === SLANG_STATUS.CONFIRMED && e.content && e.meaning)
      .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
      .slice(0, max)
      .map(publicSlangEntry);
  }

  const slangInjectedBySession = new Map();

  function resetSlangSession(sessionId) {
    if (sessionId) slangInjectedBySession.delete(String(sessionId));
  }

  function withSlangContext(promptText, opts = {}) {
    const curDate = new Date(now());
    const timeLine = `【当前时间】${curDate.toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
    const parts = [timeLine];
    if (cfg.slang?.enabled !== false) {
      const block = buildSlangContext(runtimeState.slang.entries, cfg.slang?.injectMax ?? 8);
      if (block) {
        const sid = opts && opts.sessionId ? String(opts.sessionId) : '';
        if (sid) {
          const compactionAt = Number(opts.compactionAt) || 0;
          const prev = slangInjectedBySession.get(sid);
          const changed = !prev || prev.block !== block || prev.compactionAt !== compactionAt || opts.force === true;
          if (changed) {
            parts.push(block);
            if (slangInjectedBySession.has(sid)) slangInjectedBySession.delete(sid);
            slangInjectedBySession.set(sid, { block, compactionAt });
            if (slangInjectedBySession.size > 200) {
              const oldest = slangInjectedBySession.keys().next().value;
              if (oldest !== undefined) slangInjectedBySession.delete(oldest);
            }
          }
        } else {
          parts.push(block);
        }
      }
    }
    return parts.join('\n\n') + '\n\n' + promptText;
  }

  return {
    slangWindows,
    slangExtractionCooldowns,
    slangSubmitTimes,
    slangResearchingIds,
    learnerSessions,
    learnerCollectors,
    learnerWaiters,
    getLearnerSessionId: () => slangLearnerSessionId,
    saveSlangStore,
    queueSlangTask,
    ensureSlangLearnerSession,
    invalidateSlangLearnerSession,
    waitLearnerTurn,
    runSlangExtraction,
    runSlangResearch,
    sweepSlangExtraction,
    feedSlangWindow,
    allowSlangSubmit,
    publicSlangEntry,
    confirmedSlangListV2,
    withSlangContext,
    resetSlangSession
  };
}
