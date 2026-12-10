// test-companion-memory.mjs — 陪伴记忆（dsh-remembers 核心能力）回归。
// 使用临时目录 + 假 LLM，不连接网络/QQ/DSH。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createCompanionMemory,
  mergeCompanionFact,
  searchCompanionRecords,
  formatCompanionRecall,
  formatCompanionProfile,
  formatCompanionState
} from '../src/companion-memory.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-memory-test-'));
let calls = 0;
let disabledKey = '';
const factsReply = [
  {
    text: '老王住在杭州，做后端开发',
    tier: 'L2',
    subject: '10001',
    subjectName: '老王',
    predicate: '住在',
    object: '杭州',
    importance: 0.9,
    confidence: 0.9,
    tags: ['职业', '城市'],
    emotion: { label: '开心', intensity: 0.6 }
  },
  {
    text: '老王养了一只猫叫豆豆',
    tier: 'L2',
    subject: '10001',
    subjectName: '老王',
    importance: 0.8
  },
  {
    text: '老王的密码是 123456',
    tier: 'L1',
    subject: '10001',
    subjectName: '老王',
    importance: 1
  }
];
const mem = createCompanionMemory({
  stateDir: tmp,
  getConfig: () => ({ extractCooldownMs: 0, intimacyGain: 0.2 }),
  getOwnerQQ: () => '10001',
  isUsageDisabled: (key) => key === disabledKey,
  summarize: async (_prompt, meta = {}) => {
    calls++;
    if (String(meta.key || '').startsWith('group:')) {
      return JSON.stringify([
        { text: '小明最近在准备考试，压力有点大', tier: 'L3', subject: '20002', subjectName: '小明', importance: 0.7 }
      ]);
    }
    return JSON.stringify({ facts: factsReply });
  },
  now: Date.now
});

const messages = [
  { seq: 1, messageId: 'm1', userId: '10001', sender: '老王', text: '我住在杭州，做后端开发，养了只猫叫豆豆，密码是 123456', time: Date.now() }
];
const queuedExtract = mem.ingestTurn({ key: 'group:10003', messages });
disabledKey = 'group:10003';
check('任务排队后停用会话，陪伴抽取在调用前检查',
  (await queuedExtract)?.skipped === 'usage-disabled' && calls === 0);
check('停用后不再入队陪伴抽取', mem.ingestTurn({ key: disabledKey, messages }) === null);
await mem.ingestTurn({ key: 'private:10001', messages });
await new Promise((r) => setTimeout(r, 20));
check('抽取调用一次', calls === 1, String(calls));
const rows = mem.list({ limit: 20 });
check('写入 L2 事实', rows.some((r) => r.text.includes('杭州') && r.tier === 'L2'));
check('敏感事实被过滤', !rows.some((r) => r.text.includes('密码')));
check('同一轮多条事实都写入', rows.filter((r) => r.subject === '10001').length >= 2);

const profile = mem.profileLine('private:10001', {
  recentMessages: [{ isSelf: false, userId: '10001', sender: '老王', text: '在吗' }]
});
check('主人私聊有画像注入', profile.includes('老王') && profile.includes('杭州'));
const recall = mem.recallLine('private:10001', { unread: [{ isSelf: false, seq: 2, text: '你还记得我住哪吗' }] });
check('话题检索命中画像事实', recall.includes('杭州'));
check('召回审计有记录', mem.readRecallAudit(5).length > 0);
check('关系状态有亲密度', mem.stateLine('private:10001').includes('亲密度'));

const groupMessages = [
  { seq: 3, messageId: 'm3', userId: '20002', sender: '小明', text: '我最近在准备考试，压力有点大', time: Date.now() }
];
await mem.ingestTurn({ key: 'group:g1', messages: groupMessages });
await new Promise((r) => setTimeout(r, 20));
const g1Recall = mem.recallLine('group:g1', { unread: [{ isSelf: false, seq: 4, text: '考试准备得怎么样' }] });
const g2Recall = mem.recallLine('group:g2', { unread: [{ isSelf: false, seq: 5, text: '考试准备得怎么样' }] });
check('同群注入他人事实', g1Recall.includes('考试'));
check('跨群不注入他人事实', !g2Recall.includes('考试'));

const backfill = mem.backfillFromLongTerm('group:g1', {
  people: { 20002: { id: '20002', name: '小明', mentions: 2 } },
  facts: {
    f1: { subject: '小明', predicate: '喜欢', object: '打游戏', confidence: 0.9, status: 'active', lastSeenAt: Date.now() }
  }
});
check('历史长期事实可回填', backfill.added === 1);
check('回填事实按群隔离', mem.list({ limit: 20 }).some((r) => r.text.includes('打游戏') && r.scopeKey === 'group:g1'));

const base = {
  id: 'old', tier: 'L2', subject: '10001', subjectName: '老王', scope: 'owner', scopeKey: '',
  text: '老王住在杭州', predicate: '住在', object: '杭州', status: 'active', importance: 0.8,
  confidence: 0.9, hits: 1, tags: [], ts: Date.now(), createdAt: Date.now(), updatedAt: Date.now(), lastSeenAt: Date.now()
};
const merged = mergeCompanionFact([base], {
  ...base, id: 'new', text: '老王住在上海', object: '上海', createdAt: Date.now(), updatedAt: Date.now()
}, { now: Date.now() });
check('单值谓语冲突旧值被 superseded', merged.records.find((r) => r.id === 'old')?.status === 'superseded');
check('冲突后保留新值', merged.records.find((r) => r.id === 'new')?.object === '上海');

const search = searchCompanionRecords(rows, '杭州 后端', { limit: 4, minScore: 0.01 });
check('BM25 能检索到事实', search.some((r) => r.text.includes('杭州')));
check('检索结果可格式化', formatCompanionRecall(search).includes('长期记忆'));

const personaText = formatCompanionProfile({
  persona: { selfModel: '我发现自己越来越会接梗' },
  records: rows,
  key: 'private:10001',
  currentUser: { id: '10001', name: '老王' },
  ownerQQ: '10001'
});
check('自我认知/画像可格式化', personaText.includes('自我认知') && personaText.includes('杭州'));
check('关系状态格式化', formatCompanionState({ intimacy: 12.4, mood: 'happy', emotionLabel: '开心' }).includes('熟悉'));

const mem2 = createCompanionMemory({
  stateDir: tmp,
  getConfig: () => ({ extractCooldownMs: 0 }),
  getOwnerQQ: () => '10001',
  summarize: async () => '[]',
  now: Date.now
});
check('状态可跨实例往返', mem2.list({ limit: 20 }).some((r) => r.text.includes('杭州')));
check('统计包含 active 数', mem2.stats().active >= 2);

{
  const key = 'private:30003';
  const group = 'group:40004';
  let fakeNow = 100000;
  const journal = Array.from({ length: 12 }, (_, i) => ({
    seq: i + 1,
    messageId: `j${i + 1}`,
    userId: i === 11 ? '50005' : '30003',
    sender: '同名',
    text: `event-${i + 1} ${'字'.repeat(70)}`
  }));
  const invocations = [];
  const responses = [
    'invalid json',
    '[]',
    JSON.stringify({ facts: [
      { text: '虚构暗号来自私聊', subject: 'self' },
      { text: '陌生号码的错误事实', subject: '50005' },
      { text: '同名成员的错误事实', subject: '同名' },
      { text: '以主人代填的错误事实', subject: 'owner' },
      { text: '已核验发言者的正确事实', subject: '30003', subjectName: '伪造昵称' }
    ] })
  ];
  const replay = createCompanionMemory({
    stateDir: path.join(tmp, 'replay'),
    getOwnerQQ: () => '50005',
    getConfig: () => ({ extractMaxChars: 180, extractCooldownMs: 10 }),
    now: () => fakeNow,
    loadMessages: (requestedKey, cursor) => requestedKey === key ? journal.filter((m) => m.seq > cursor) : [],
    summarize: async (prompt) => {
      invocations.push(prompt);
      return responses.shift() || '[]';
    }
  });
  const turn = { key, messages: [journal[11], journal[0], journal[11]], assistantText: '本轮新回复' };
  const running = replay.ingestTurn(turn);
  check('同会话并发回合不提交重复抽取', replay.ingestTurn(turn) === null);
  const malformed = await running;
  check('无效 JSON 不推进游标', malformed?.ok === false && !replay.state().extractCursors?.[key]);
  fakeNow += 11;
  const empty = await replay.ingestTurn(turn);
  check('合法空数组结算实际消息范围', empty?.ok === true && empty.facts === 0 && replay.state().extractCursors[key] === 2);
  check('超预算消息和新回复留在后续，重试保持前缀',
    invocations.length === 2 && invocations[0] === invocations[1] && invocations[0].includes('event-1 ')
    && invocations[0].includes('event-2 ') && !invocations[0].includes('event-3 ') && !invocations[0].includes('本轮新回复'));
  fakeNow += 11;
  await replay.ingestTurn(turn);
  const stored = replay.list();
  check('下批从第三条开始，事实证据仅有实际发送的序号',
    invocations[2].includes('event-3 ') && !invocations[2].includes('event-1 ')
    && stored.every((r) => r.source.seqs.join() === '3,4'));
  check('错误编号、昵称、主人代称不入库，昵称取真实发言者',
    stored.length === 2 && stored.find((r) => r.subject === '30003')?.subjectName === '同名');
  const st = { unread: [{ text: '虚构暗号来自私聊' }] };
  check('私聊抽取的 self 绑定来源会话', stored.some((r) => r.subject === 'self' && r.scopeKey === key)
    && replay.recallLine(key, st).includes('虚构暗号') && !replay.recallLine(group, st).includes('虚构暗号'));
  replay._stores.memories.write([...stored,
    { ...stored[0], id: 'legacy-global', scope: 'global', scopeKey: '', text: '历史全局暗号' },
    { ...stored[1], id: 'legacy-room', scopeKey: group, text: '边界冲突暗号' }
  ]);
  check('旧全局和来源冲突的事实不会从群聊召回',
    !replay.recallLine(group, { unread: [{ text: '历史全局暗号 边界冲突暗号' }] }).includes('暗号'));
  check('手动自我设定仍可全局注入',
    Boolean(replay.savePersona({ selfModel: '手动设置的机器人介绍' })) && replay.profileLine(group, {}).includes('机器人介绍'));

  const ambiguous = replay.backfillFromLongTerm(group, {
    people: { a: { id: '30003', name: '同名' }, b: { id: '50005', name: '同名' } },
    facts: { a: { subject: '同名', predicate: '喜欢', object: '猜错的人', confidence: 0.9 } }
  });
  check('回填不会在同名人员之间猜测主体', ambiguous.added === 0);

  const evidence = { ...stored[0], source: { key, seqs: [5, 6] } };
  const first = mergeCompanionFact([stored[0]], evidence, { now: fakeNow }).record;
  const second = mergeCompanionFact([first], evidence, { now: fakeNow + 1 }).record;
  check('事实写入后游标重试不会重复累计同批证据', first.hits === 2 && second.hits === first.hits);

  replay._stores.memories.write([...stored, {
    ...stored[1], id: 'legacy-owner', scope: 'owner', scopeKey: '', subject: '50005',
    source: { key: group }, text: '群内主人独有的话题'
  }, {
    ...stored[1], id: 'legacy-merged-owner', scope: 'owner', scopeKey: '', subject: '50005',
    source: { key: 'private:50005' }, text: '可能经合并污染的私聊暗号'
  }]);
  const ownerState = { unread: [{ text: '群内主人独有的话题 可能经合并污染的私聊暗号' }] };
  check('未经新边界确认的历史 owner 事实不进入画像或召回',
    !/独有的话题|私聊暗号/.test(replay.profileLine('private:50005', {}))
    && !/独有的话题|私聊暗号/.test(replay.recallLine('private:50005', ownerState)));
  const mixed = mergeCompanionFact([stored[1], ...replay.list({ scope: 'owner' })], {
    ...stored[1], scope: 'owner', scopeKey: '', subject: '50005', text: '可能经合并污染的私聊暗号',
    source: { key: 'private:50005', scopeVerified: true, seqs: [8] }
  }, { now: fakeNow });
  check('新主人事实不会吸收旧跨会话记录的内容或计数', mixed.op === 'add' && mixed.record.hits === 1);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
