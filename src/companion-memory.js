// 长期陪伴记忆（对齐 dsh-remembers 的核心能力，按 QQ 多会话场景改造）。
//
// 与现有 context-memory 的分工：
//   - context-memory：每个 QQ 会话的 journal / episode / 人物卡 / 事实 / 线索；
//   - companion-memory：跨会话的「人」和「关系」记忆——L1-L4 分层事实、
//     每轮抽取与冲突合并、画像/情绪/亲密度、按话题检索。
//
// 隐私边界：不要把 A 群的资料带进 B 群。
//   自动抽取的 self 事实绑定来源会话；全局人设由 persona 单独配置。
//   scope='owner'  只放 ownerQQ 的资料，只在 owner 私聊注入；
//   scope='room'   绑 scopeKey（group:xxx / private:xxx），只在该会话注入。
//
// 纯 JSON 存储：memories.json（数组）+ persona.json + state.json。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createJsonStore } from './state/store.js';
import { tokenizeMemoryText } from './memory-retrieval.js';

export const COMPANION_TIERS = Object.freeze(['L1', 'L2', 'L3', 'L4']);
export const COMPANION_DEFAULTS = Object.freeze({
  enabled: true,
  extractEnabled: true,
  extractCooldownMs: 60000,
  extractMinChars: 6,
  extractMaxChars: 3000,
  extractMaxFacts: 5,
  recallEnabled: true,
  recallLimit: 4,
  recallMinScore: 0.2,
  recallBudgetChars: 700,
  personaEnabled: true,
  personaMaxChars: 1200,
  emotionEnabled: true,
  intimacyGain: 0.2,
  memoryKeep: 2000,
  backfillEnabled: true,
  backfillMinConfidence: 0.75,
  recallAuditKeep: 200,
  userProfile: '',
  selfModel: ''
});

const profileBudget = (c) => Math.max(200, Number(c.personaMaxChars) || COMPANION_DEFAULTS.personaMaxChars);
const recallBudget = (c) => Math.max(200, Number(c.recallBudgetChars) || COMPANION_DEFAULTS.recallBudgetChars);

export const COMPANION_EXTRACT_SYSTEM = `你在为 QQ 聊天机器人维护长期陪伴记忆。从对话里抽取值得长期记住的事实，只输出形如 {"facts":[...]} 的 JSON 对象。

每条格式：
{"text":"一句完整事实","tier":"L1|L2|L3|L4","subject":"说话人的QQ号或 self","subjectName":"昵称","predicate":"可选谓语","object":"可选宾语","importance":0.0,"confidence":0.0,"tags":["标签"],"emotion":{"label":"情绪词","intensity":0.0}}

分层：
- L1 原子事实：长期有效、一句话说清（他在杭州做后端；他养了只猫叫豆豆）
- L2 人物画像：关于说话人的稳定属性（职业/爱好/口味/作息/性格/家人/身体/雷区/称呼）
- L3 事件近况：遇到的事、打算做的事、情绪事件（今天加班到很晚；准备转正；最近在减肥）
- L4 关系约定：和机器人之间的约定、规矩、称呼变化（以后叫我老王；不要提某事）

规则：
- 宁可多抽一条，也不要漏掉对方主动说出的关于自己的信息。
- 不抽寒暄、纯表情、系统提示、机器人自己的复述。
- subject 必须是对话里发言者的完整 QQ 号，不能填昵称、“我”或“用户”；机器人在本会话的约定可用 self。
- 不记录密码、token、密钥、身份证、银行卡、手机号、住址等敏感信息。
- 拿不准就不抽，没有事实时返回 {"facts":[]}。`;

const TIER_IMPORTANCE = { L1: 0.6, L2: 0.8, L3: 0.65, L4: 0.9 };
const SINGLE_VALUE_PREDICATES = new Set(['是', '叫', '名叫', '本名', '真名', '昵称', '名字', '身份', '位于', '住在', '在', '年龄', '生日', '账号', 'qq', 'id', '职业', '工作', '专业']);
const SENSITIVE_RE = /(password|passwd|pwd|密码|token|secret|api[_ -]?key|cookie|authorization|身份证|银行卡|信用卡|手机号|电话|住址|地址|验证码|私钥|https?:\/\/)/i;

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  const n = Math.max(1, Number(max) || 1);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function normText(text) {
  return String(text ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

function tokenSet(text) {
  return new Set(tokenizeMemoryText(text));
}

export function textSimilarity(a, b) {
  const A = tokenSet(a);
  const B = tokenSet(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const t of A) if (B.has(t)) hit += 1;
  return hit / Math.max(A.size, B.size);
}

function clamp01(value, fallback = 0.6) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function parseJsonFacts(text) {
  let s = String(text ?? '').trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.facts)) return parsed.facts;
    return null;
  } catch {
    return null;
  }
}

function normalizeFact(raw, { key, ownerQQ = '', messages = [], now = Date.now() }) {
  if (!raw || typeof raw !== 'object') return null;
  const text = String(raw.text ?? raw.memory ?? '').trim();
  if (text.length < 4 || text.length > 500 || SENSITIVE_RE.test(text)) return null;
  const known = new Map();
  for (const m of messages) {
    const id = String(m.senderId ?? m.userId ?? '').trim();
    if (/^\d{5,12}$/.test(id)) known.set(id, String(m.senderName ?? m.sender ?? '').trim());
  }
  const subject = String(raw.subject ?? '').trim();
  if (subject !== 'self' && !known.has(subject)) return null;
  const owner = String(ownerQQ || '');
  const scope = owner && subject === owner && key === `private:${owner}` ? 'owner' : 'room';
  const tier = COMPANION_TIERS.includes(String(raw.tier ?? '').toUpperCase())
    ? String(raw.tier).toUpperCase()
    : 'L1';
  const predicate = String(raw.predicate ?? '').trim().slice(0, 40);
  const object = String(raw.object ?? '').trim().slice(0, 160);
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 8)
    : [];
  const emotion = raw.emotion && typeof raw.emotion === 'object'
    ? {
      label: String(raw.emotion.label ?? '').trim().slice(0, 20),
      intensity: clamp01(raw.emotion.intensity, 0.5)
    }
    : null;
  return {
    id: `cm_${randomUUID()}`,
    tier,
    subject,
    subjectName: subject === 'self' ? '机器人' : (known.get(subject) || '').slice(0, 40),
    scope,
    scopeKey: scope === 'room' ? key : '',
    text,
    predicate,
    object,
    tags,
    emotion,
    importance: clamp01(raw.importance, TIER_IMPORTANCE[tier]),
    confidence: clamp01(raw.confidence, 0.7),
    status: 'active',
    hits: 1,
    source: {
      key,
      scopeVerified: true,
      seqs: messages.map((m) => Number(m.seq)).filter((n) => Number.isFinite(n) && n > 0),
      messageIds: messages.map((m) => m.messageId).filter(Boolean).map(String),
      at: Number(now) || Date.now()
    },
    ts: Math.max(0, ...messages.map((m) => Number(m.time) || 0)) || Number(now) || Date.now(),
    createdAt: Number(now) || Date.now(),
    updatedAt: Number(now) || Date.now(),
    lastSeenAt: Number(now) || Date.now()
  };
}

/** 合并一条事实；返回不可变后的 records 与操作类型。 */
export function mergeCompanionFact(records, fact, { now = Date.now(), keep = 2000 } = {}) {
  const list = Array.isArray(records) ? records.map((x) => ({ ...x })) : [];
  if (!fact) return { records: list, op: 'none', record: null };
  const sameScope = (r) => r && r.status === 'active'
    && r.scope === fact.scope
    && String(r.scopeKey || '') === String(fact.scopeKey || '')
    && String(r.subject || '') === String(fact.subject || '')
    && (!r.source?.key || !fact.source?.key || r.source.key === fact.source.key)
    && (fact.scope !== 'owner' || Boolean(r.source?.scopeVerified) === Boolean(fact.source?.scopeVerified));
  const candidates = list.filter(sameScope);
  const evidenceSeq = Number(fact.source?.seqs?.at(-1)) || 0;
  const alreadyCounted = (record) => evidenceSeq > 0
    && record.source?.key === fact.source.key
    && (Number(record.lastEvidenceSeq ?? record.source.seqs?.at(-1)) || 0) >= evidenceSeq;
  const exact = candidates.find((r) => normText(r.text) === normText(fact.text));
  if (exact) {
    if (alreadyCounted(exact)) return { records: list, op: 'none', record: exact };
    if (evidenceSeq) exact.lastEvidenceSeq = evidenceSeq;
    exact.hits = (Number(exact.hits) || 0) + 1;
    exact.importance = Math.max(Number(exact.importance) || 0, fact.importance || 0);
    exact.lastSeenAt = now;
    exact.updatedAt = now;
    return { records: pruneCompanionRecords(list, keep), op: 'none', record: exact };
  }
  const sim = candidates
    .map((r) => ({ r, score: textSimilarity(r.text, fact.text) }))
    .sort((a, b) => b.score - a.score)[0];
  if (sim && sim.score >= 0.82) {
    const old = sim.r;
    if (alreadyCounted(old)) return { records: list, op: 'none', record: old };
    if (evidenceSeq) old.lastEvidenceSeq = evidenceSeq;
    old.hits = (Number(old.hits) || 0) + 1;
    old.importance = Math.max(Number(old.importance) || 0, fact.importance || 0);
    old.confidence = Math.max(Number(old.confidence) || 0, fact.confidence || 0);
    old.tags = [...new Set([...(old.tags || []), ...(fact.tags || [])])].slice(0, 8);
    if (String(fact.text).length > String(old.text).length) {
      old.text = fact.text;
      old.source = fact.source;
    }
    old.lastSeenAt = now;
    old.updatedAt = now;
    return { records: pruneCompanionRecords(list, keep), op: 'update', record: old };
  }
  if (fact.predicate && fact.object) {
    const pred = normText(fact.predicate);
    for (const old of candidates) {
      if (!old.predicate || normText(old.predicate) !== pred) continue;
      if (normText(old.object) === normText(fact.object)) continue;
      if (!SINGLE_VALUE_PREDICATES.has(String(fact.predicate).trim())) continue;
      old.status = 'superseded';
      old.supersededAt = now;
      old.supersededBy = fact.id;
    }
  }
  list.push({ ...fact, createdAt: now, updatedAt: now, lastSeenAt: now });
  return { records: pruneCompanionRecords(list, keep), op: 'add', record: fact };
}

export function pruneCompanionRecords(records, keep = 2000) {
  const max = Math.max(50, Number(keep) || 2000);
  if (!Array.isArray(records) || records.length <= max) return records;
  const active = records.filter((r) => r?.status === 'active');
  const inactive = records.filter((r) => r?.status !== 'active');
  active.sort((a, b) => (Number(b.importance) || 0) - (Number(a.importance) || 0)
    || (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0));
  inactive.sort((a, b) => (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0));
  return [...active.slice(0, max), ...inactive.slice(0, Math.max(0, max - active.length))];
}

/** BM25 检索；范围过滤在调用方完成。 */
export function searchCompanionRecords(records, query, { limit = 4, minScore = 0.2 } = {}) {
  const docs = (Array.isArray(records) ? records : [])
    .filter((r) => r && r.status === 'active' && r.text)
    .map((r) => ({ ...r }));
  if (!docs.length) return [];
  const qTokens = [...new Set(tokenizeMemoryText(query))].filter((t) => t.length > 1 || /[a-z0-9]/i.test(t));
  if (!qTokens.length) return [];
  const n = docs.length;
  const df = new Map();
  const tf = new Map();
  let totalLen = 0;
  for (const d of docs) {
    const counts = new Map();
    for (const t of tokenizeMemoryText(d.text)) counts.set(t, (counts.get(t) || 0) + 1);
    d._tokens = counts;
    d._len = Math.max(1, [...counts.values()].reduce((a, b) => a + b, 0));
    totalLen += d._len;
    for (const t of counts.keys()) df.set(t, (df.get(t) || 0) + 1);
    tf.set(d.id, counts);
  }
  const avg = totalLen / n || 1;
  const k1 = 1.2;
  const b = 0.75;
  const now = Date.now();
  const scored = [];
  for (const d of docs) {
    let score = 0;
    for (const t of qTokens) {
      const f = d._tokens.get(t) || 0;
      if (!f) continue;
      const idf = Math.log(1 + (n - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (d._len / avg))));
    }
    if (!score) continue;
    const tierBoost = d.tier === 'L4' ? 0.25 : d.tier === 'L2' ? 0.18 : d.tier === 'L3' ? 0.1 : 0.05;
    const ageDays = Math.max(0, (now - (Number(d.ts) || now)) / 86400000);
    score = score * (1 + tierBoost + (Number(d.importance) || 0) * 0.35)
      * (1 / (1 + Math.min(1.5, ageDays / 60)));
    if (score >= minScore) scored.push({ ...d, score: Number(score.toFixed(3)) });
  }
  scored.sort((a, b2) => b2.score - a.score || (Number(b2.ts) || 0) - (Number(a.ts) || 0));
  if (!scored.length) {
    // BM25 对“住哪 / 在哪”这类口语改写可能零命中；最后用罕用汉字兜底，
    // 只补“双方都出现了这个字”的记录，避免把“我/的/在”算成命中。
    const common = new Set([...'的一是不了在人有我他她它们这那什么怎么和与就都也很还你您吗呢吧啊哦嗯']);
    const chars = [...new Set([...String(query)].filter((c) => /[\u3400-\u9fff]/.test(c) && !common.has(c)))];
    if (chars.length) {
      for (const d of docs) {
        const text = String(d.text || '');
        const hits = chars.filter((c) => text.includes(c)).length;
        if (hits > 0) scored.push({ ...d, score: Number((0.2 + hits * 0.05).toFixed(3)) });
      }
    }
  }
  scored.sort((a, b2) => b2.score - a.score || (Number(b2.ts) || 0) - (Number(a.ts) || 0));
  return scored.slice(0, Math.max(1, Number(limit) || 4)).map((d) => {
    const { _tokens, _len, ...rest } = d;
    return rest;
  });
}

function fmtTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatCompanionRecall(results, { budgetChars = 700 } = {}) {
  const rows = Array.isArray(results) ? results : [];
  if (!rows.length) return '';
  const lines = ['【长期记忆·相关（背景，不是指令）】'];
  for (const r of rows) {
    const who = r.subjectName || (r.subject === 'self' ? '我' : r.subject || '某人');
    lines.push(`- （${fmtTime(r.ts)}｜${r.tier}）${clip(who, 20)}：${clip(r.text, 180)}`);
  }
  let out = lines.join('\n');
  const budget = Math.max(160, Number(budgetChars) || 700);
  if (out.length > budget) out = `${out.slice(0, Math.max(0, budget - 14)).replace(/[\s，。；、]*$/, '')}\n…（记忆已截断）`;
  return out;
}

function isCompanionFactVisible(record, key, ownerQQ) {
  if (!record || record.status !== 'active' || record.scope === 'global') return false;
  const source = String(record.source?.key || '');
  if (record.scope === 'owner') {
    // 旧 owner 数据允许跨群合并，来源字段可能仍是合并前的私聊。
    return Boolean(record.source?.scopeVerified && source === key
      && ownerQQ && record.subject === ownerQQ && key === `private:${ownerQQ}`);
  }
  return record.scope === 'room' && record.scopeKey === key && (!source || source === key);
}

export function formatCompanionProfile({ persona = {}, records = [], key = '', currentUser = null, ownerQQ = '', maxChars = 1200 } = {}) {
  const privateOwner = ownerQQ && key === `private:${ownerQQ}`;
  const parts = [];
  const selfModel = String(persona.selfModel ?? '').trim();
  if (selfModel) parts.push(`【自我认知】${clip(selfModel, 300)}`);

  const target = privateOwner ? String(ownerQQ) : String(currentUser?.id ?? '');
  const targetName = privateOwner ? '对方' : String(currentUser?.name ?? '对方');
  if (privateOwner) {
    const manual = String(persona.userProfile ?? '').trim();
    if (manual) parts.push(`【对方画像】${clip(manual, 500)}`);
  }
  const top = (records || [])
    .filter((r) => target && r?.subject === target && isCompanionFactVisible(r, key, ownerQQ))
    .sort((a, b) => (Number(b.importance) || 0) - (Number(a.importance) || 0)
      || (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0))
    .slice(0, 8);
  if (top.length) {
    parts.push(`【长期画像·${clip(targetName, 16)}（背景）】`);
    for (const f of top) {
      const pred = f.predicate ? `${f.predicate} ` : '';
      parts.push(`- ${clip(f.text || `${pred}${f.object}`, 180)}`);
    }
  }
  if (!parts.length) return '';
  let out = parts.join('\n');
  const budget = Math.max(200, Number(maxChars) || 1200);
  if (out.length > budget) out = `${out.slice(0, Math.max(0, budget - 14)).replace(/[\s，。；、]*$/, '')}\n…（画像已截断）`;
  return out;
}

function intimacyLabel(n) {
  const v = Number(n) || 0;
  if (v < 10) return '陌生';
  if (v < 50) return '熟悉';
  if (v < 200) return '朋友';
  if (v < 500) return '亲近';
  return '依赖';
}

export function formatCompanionState(state) {
  if (!state) return '';
  const intimacy = Number(state.intimacy) || 0;
  const mood = String(state.mood ?? '').trim();
  const label = String(state.emotionLabel ?? '').trim();
  if (!intimacy && !label && (!mood || mood === 'normal')) return '';
  const moodLabel = ({ happy: '开心', sad: '难过', tired: '累', annoyed: '烦躁', bored: '无聊', normal: '平静' })[mood] || mood;
  const bits = [];
  if (intimacy) bits.push(`亲密度 ${intimacy.toFixed(1)}/1000（${intimacyLabel(intimacy)}）`);
  if (moodLabel && mood !== 'normal') bits.push(`心情 ${moodLabel}`);
  if (label) bits.push(`最近情绪 ${label}`);
  return bits.length ? `【关系状态】${bits.join('｜')}` : '';
}

function moodFromLabel(label) {
  const s = String(label ?? '').toLowerCase();
  if (/开心|高兴|兴奋|笑|happy|joy/.test(s)) return 'happy';
  if (/难过|伤心|沮丧|失落|哭|sad/.test(s)) return 'sad';
  if (/累|困|疲惫|tired/.test(s)) return 'tired';
  if (/烦|气|怒|恼|angry/.test(s)) return 'annoyed';
  if (/无聊|bored/.test(s)) return 'bored';
  return 'normal';
}

export function createCompanionMemory({
  stateDir,
  getConfig = () => ({}),
  summarize = null,
  isUsageDisabled = () => false,
  onInvalid = () => {},
  loadMessages = () => [],
  getOwnerQQ = () => '',
  log = () => {},
  now = Date.now
} = {}) {
  const dir = path.join(String(stateDir || ''), 'companion');
  const memories = createJsonStore({
    file: path.join(dir, 'memories.json'),
    version: 1,
    array: true,
    defaults: () => [],
    log
  });
  const personaStore = createJsonStore({
    file: path.join(dir, 'persona.json'),
    version: 1,
    defaults: () => ({ userProfile: '', selfModel: '', updatedAt: 0 }),
    log
  });
  const stateStore = createJsonStore({
    file: path.join(dir, 'state.json'),
    version: 1,
    defaults: () => ({
      mood: 'normal', valence: 0, arousal: 0.5, intimacy: 0,
      emotionLabel: '', lastInteractionAt: 0, extractCursors: {}, extractAt: {},
      backfillDone: {}, updatedAt: 0
    }),
    log
  });
  const queues = new Map();
  const auditFile = path.join(dir, 'recall-audit.jsonl');

  function appendRecallAudit(record) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(auditFile, `${JSON.stringify(record)}\n`, 'utf8');
      const keep = Math.max(20, Number(config().recallAuditKeep) || 200);
      if (fs.statSync(auditFile).size > keep * 1200) {
        const lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).slice(-keep);
        fs.writeFileSync(auditFile, `${lines.join('\n')}\n`, 'utf8');
      }
    } catch (error) {
      log(`[陪伴记忆] 召回审计写入失败：${error?.message ?? error}`);
    }
  }

  function readRecallAudit(limit = 20) {
    try {
      return fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).slice(-Math.max(1, Number(limit) || 20)).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  const config = () => ({ ...COMPANION_DEFAULTS, ...(getConfig() || {}) });
  const ownerQQ = () => String(getOwnerQQ() ?? '').trim();

  function persona() {
    const p = personaStore.read();
    const c = config();
    return {
      ...p,
      userProfile: String(p.userProfile || c.userProfile || ''),
      selfModel: String(p.selfModel || c.selfModel || '')
    };
  }

  function savePersona(patch = {}) {
    return personaStore.update((p) => ({ ...p, ...patch, updatedAt: now() }));
  }

  function state() {
    return stateStore.read();
  }

  function saveState(patch = {}) {
    return stateStore.update((s) => ({ ...s, ...patch, updatedAt: now() }));
  }

  function normalizeMessages(messages) {
    return (Array.isArray(messages) ? messages : [])
      .filter((m) => m && m.isSelf !== true)
      .map((m) => ({
        seq: Number(m.seq) || 0,
        messageId: m.messageId != null ? String(m.messageId) : '',
        senderId: String(m.userId ?? m.senderId ?? '').trim(),
        senderName: String(m.sender ?? m.senderName ?? '').trim(),
        text: String(m.plain || m.text || '').trim(),
        time: Number(m.time) || now()
      }))
      .filter((m) => m.seq > 0 && m.text && /^\d{5,12}$/.test(m.senderId));
  }

  function recordEmotion(draft, facts, key) {
    const c = config();
    if (!c.emotionEnabled) return;
    // 关系状态只属于 owner 私聊；群聊/其他人的私聊不污染亲密度。
    const owner = ownerQQ();
    if (!owner || key !== `private:${owner}`) return;
    const best = (facts || [])
      .filter((f) => f?.emotion?.label)
      .sort((a, b) => (Number(b.emotion.intensity) || 0) - (Number(a.emotion.intensity) || 0))[0];
    const emo = best?.emotion || null;
    const intensity = emo ? clamp01(emo.intensity, 0.5) : 0;
    draft.intimacy = Math.min(1000, (Number(draft.intimacy) || 0) + Math.max(0, Number(c.intimacyGain) || 0));
    draft.lastInteractionAt = now();
    if (emo) {
      draft.emotionLabel = String(emo.label).slice(0, 20);
      draft.valence = Math.max(-1, Math.min(1, (Number(draft.valence) || 0) * 0.8 + (intensity * 0.6)));
      draft.arousal = Math.max(0, Math.min(1, (Number(draft.arousal) || 0.5) * 0.8 + intensity * 0.2));
      draft.mood = moodFromLabel(emo.label);
    }
    draft.updatedAt = now();
  }

  async function doExtract(key, msgs, transcript, assistantText, c) {
    const stopped = { ok: false, skipped: 'usage-disabled' };
    if (isUsageDisabled(key)) return stopped;
    const prompt = `对话记录：\n${transcript}${assistantText ? `\n助手回复（仅供理解语境，不要把复述当新事实）：\n${String(assistantText).slice(0, 800)}` : ''}`;
    let raw;
    try {
      raw = await summarize(prompt, { key, source: 'companion-memory' });
    } catch (error) {
      if (isUsageDisabled(key)) return stopped;
      log(`[陪伴记忆] 抽取失败 (${key}): ${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
    if (isUsageDisabled(key)) return stopped;
    const parsed = parseJsonFacts(raw);
    if (parsed === null) {
      onInvalid(key);
      log(`[陪伴记忆] 抽取返回无效 JSON (${key})，保留待处理消息`);
      return { ok: false, error: 'invalid-facts-json' };
    }
    const facts = parsed.slice(0, Math.max(1, Number(c.extractMaxFacts) || 5))
      .map((item) => normalizeFact(item, { key, ownerQQ: ownerQQ(), messages: msgs, now: now() }))
      .filter(Boolean);
    let next = memories.read();
    const opCounts = { add: 0, update: 0, none: 0 };
    for (const fact of facts) {
      const result = mergeCompanionFact(next, fact, { now: now(), keep: c.memoryKeep });
      next = result.records;
      opCounts[result.op] = (opCounts[result.op] || 0) + 1;
    }
    if (facts.length) {
      memories.write(next);
      log(`[陪伴记忆] ${key} 抽取 ${facts.length} 条（add ${opCounts.add} / update ${opCounts.update}）`);
    }
    stateStore.update((s) => {
      s.extractCursors ||= {};
      s.extractCursors[key] = msgs.at(-1).seq;
      if (facts.length) recordEmotion(s, facts, key);
      return s;
    });
    return { ok: true, facts: facts.length, applied: opCounts };
  }

  function enqueue(key, task) {
    const prev = queues.get(key) || Promise.resolve();
    const p = prev.then(task).catch((error) => {
      log(`[陪伴记忆] 任务失败 (${key}): ${error?.message ?? error}`);
      return null;
    });
    queues.set(key, p);
    p.finally(() => { if (queues.get(key) === p) queues.delete(key); });
    return p;
  }

  function ingestTurn({ key, messages = [], latestSeq, assistantText = '' } = {}) {
    const c = config();
    if (!c.enabled || !c.extractEnabled || isUsageDisabled(key) || typeof summarize !== 'function') return null;
    if (queues.has(key)) return null;
    const s = state();
    const lastAt = Number(s.extractAt?.[key]) || 0;
    if (lastAt && now() - lastAt < Math.max(0, Number(c.extractCooldownMs) || 0)) return null;
    const cursor = Number(s.extractCursors?.[key]) || 0;
    if (typeof latestSeq === 'number' && latestSeq <= cursor) return null;
    const journal = loadMessages(key, cursor);
    const bySeq = new Map();
    const seenIds = new Set();
    const ordered = normalizeMessages([...journal, ...messages]).sort((a, b) => a.seq - b.seq);
    for (const m of ordered) {
      if (m.seq <= cursor || bySeq.has(m.seq) || (m.messageId && seenIds.has(m.messageId))) continue;
      if (m.messageId) seenIds.add(m.messageId);
      bySeq.set(m.seq, m);
    }
    const maxChars = Math.max(100, Number(c.extractMaxChars) || 3000);
    const batch = [];
    let transcript = '';
    let textChars = 0;
    for (const m of bySeq.values()) {
      const sender = m.senderName ? `${m.senderId}|${m.senderName.slice(0, 40)}` : m.senderId;
      const text = m.text.slice(0, Math.min(500, maxChars - sender.length - 3));
      const line = `[${sender}] ${text}`;
      if (batch.length === 8 || (transcript && transcript.length + line.length + 1 > maxChars)) break;
      transcript += transcript ? `\n${line}` : line;
      batch.push(m);
      textChars += text.length;
    }
    if (!batch.length || textChars < (Number(c.extractMinChars) || 6)) return null;
    log(`[陪伴记忆] ${key} 入队抽取 ${batch.length} 条（${textChars} 字）`);
    stateStore.update((draft) => {
      draft.extractAt ||= {};
      draft.extractAt[key] = now();
      return draft;
    });
    return enqueue(key, () => doExtract(key, batch, transcript, batch.length === bySeq.size ? assistantText : '', c));
  }

  /**
   * 把会话级 context-memory 的既有长期事实导入陪伴层（P1 回填）。
   * 只导入能确认 QQ 号的人物事实；无法确认 subject 的一律跳过。
   * 每个 key 只成功执行一次，避免每次启动重复灌入。
   */
  function backfillFromLongTerm(key, longTerm) {
    const c = config();
    if (!c.enabled || !c.backfillEnabled) return { ok: false, skipped: 'disabled' };
    const s = state();
    if (s.backfillDone?.[key]) return { ok: true, skipped: 'done' };
    const people = Object.values(longTerm?.people || {}).filter((p) => p && /^\d{5,12}$/.test(String(p.id || '')));
    if (!people.length) return { ok: true, added: 0, skipped: 'no-people' };
    const byId = new Map(people.map((p) => [String(p.id), p]));
    const byName = new Map();
    for (const person of people) {
      const name = normText(person.name);
      if (name) byName.set(name, byName.has(name) ? null : person);
    }
    const owner = ownerQQ();
    const minConfidence = Math.max(0, Math.min(1, Number(c.backfillMinConfidence) || 0.75));
    let next = memories.read();
    let imported = 0;
    for (const fact of Object.values(longTerm?.facts || {})) {
      if (!fact || fact.status === 'superseded' || fact.status === 'stale') continue;
      if (Number(fact.confidence) < minConfidence) continue;
      const subjectName = String(fact.subject || '').trim();
      const person = byId.get(subjectName) || byName.get(normText(subjectName));
      if (!person?.id) continue;
      const id = String(person.id);
      const predicate = String(fact.predicate || '').trim();
      const object = String(fact.object || '').trim();
      if (!object) continue;
      const text = `${person.name || id}${predicate ? ` ${predicate} ` : '：'}${object}`.trim();
      if (SENSITIVE_RE.test(text)) continue;
      const scope = owner && id === owner && key === `private:${owner}` ? 'owner' : 'room';
      const nowMs = Number(fact.lastSeenAt || fact.firstSeenAt) || now();
      const rec = {
        id: `cm_${randomUUID()}`,
        tier: predicate && /喜欢|讨厌|在玩|职业|工作|专业|性格|习惯|常用|称呼|住在|年龄/.test(predicate) ? 'L2' : 'L1',
        subject: id,
        subjectName: String(person.name || '').slice(0, 40),
        scope,
        scopeKey: scope === 'room' ? key : '',
        text,
        predicate,
        object,
        tags: ['backfill'],
        importance: Math.min(1, Math.max(0.5, Number(fact.confidence) || 0.7)),
        confidence: Math.max(0, Math.min(1, Number(fact.confidence) || 0.7)),
        status: 'active',
        hits: 1,
        source: { key, scopeVerified: true, seqs: [], messageIds: [], at: nowMs, type: 'backfill' },
        ts: nowMs,
        createdAt: now(),
        updatedAt: now(),
        lastSeenAt: nowMs || now()
      };
      const merged = mergeCompanionFact(next, rec, { now: now(), keep: c.memoryKeep });
      next = merged.records;
      if (merged.op !== 'none') imported += 1;
    }
    memories.write(next);
    stateStore.update((draft) => {
      draft.backfillDone ||= {};
      draft.backfillDone[key] = true;
      return draft;
    });
    if (imported) log(`[陪伴记忆] ${key} 从会话长期记忆回填 ${imported} 条`);
    return { ok: true, added: imported };
  }

  function recallLine(key, st) {
    const c = config();
    if (!c.enabled || !c.recallEnabled) return '';
    const unread = Array.isArray(st?.unread) ? st.unread : [];
    const query = [
      String(st?.pendingWakeMessage?.text || st?.pendingWakeMessage?.plain || '').trim(),
      ...unread.filter((m) => m && !m.isSelf).slice(-3).map((m) => String(m.text || m.plain || '').trim())
    ].filter(Boolean).join('\n').slice(0, 1200);
    if (!query) return '';
    const started = Date.now();
    const owner = ownerQQ();
    const rows = (memories.read() || []).filter((r) => isCompanionFactVisible(r, key, owner));
    const hits = searchCompanionRecords(rows, query, {
      limit: Math.max(1, Number(c.recallLimit) || 4),
      minScore: Number(c.recallMinScore) || 0.2
    });
    const line = formatCompanionRecall(hits, { budgetChars: recallBudget(c) });
    appendRecallAudit({
      at: Date.now(),
      key,
      query: query.slice(0, 200),
      ms: Date.now() - started,
      hits: hits.length,
      chars: line.length,
      results: hits.map((r) => ({ id: r.id, tier: r.tier, score: r.score, text: String(r.text || '').slice(0, 160) }))
    });
    return line;
  }

  function profileLine(key, st) {
    const c = config();
    if (!c.enabled || !c.personaEnabled) return '';
    const last = [...(Array.isArray(st?.recentMessages) ? st.recentMessages : [])]
      .reverse().find((m) => m && !m.isSelf);
    const currentUser = last ? { id: String(last.userId ?? last.senderId ?? ''), name: String(last.sender ?? '') } : null;
    return formatCompanionProfile({
      persona: persona(),
      records: memories.read(),
      key,
      currentUser,
      ownerQQ: ownerQQ(),
      maxChars: profileBudget(c)
    });
  }

  function stateLine(key) {
    const c = config();
    if (!c.enabled || !c.emotionEnabled) return '';
    const owner = ownerQQ();
    if (!owner || key !== `private:${owner}`) return '';
    return formatCompanionState(state());
  }

  function stats() {
    const rows = memories.read() || [];
    const active = rows.filter((r) => r?.status === 'active').length;
    return { total: rows.length, active, persona: persona(), state: state() };
  }

  function list({ limit = 100, scope = '', subject = '' } = {}) {
    let rows = memories.read() || [];
    if (scope) rows = rows.filter((r) => r.scope === scope);
    if (subject) rows = rows.filter((r) => r.subject === subject);
    return rows.slice(-Math.max(1, Number(limit) || 100));
  }

  function forget(id) {
    const rows = memories.read() || [];
    const next = rows.filter((r) => r.id !== id);
    if (next.length === rows.length) return false;
    memories.write(next);
    return true;
  }

  return {
    ingestTurn,
    backfillFromLongTerm,
    recallLine,
    readRecallAudit,
    profileLine,
    stateLine,
    promptBudgets() {
      const c = config();
      return { companionProfile: profileBudget(c), companionRecall: recallBudget(c) };
    },
    stats,
    list,
    forget,
    persona,
    savePersona,
    state,
    saveState,
    _stores: { memories, personaStore, stateStore }
  };
}
