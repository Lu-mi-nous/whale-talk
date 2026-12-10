// 群聊采集和研究的离线回归。消息和网关返回值均为人为构造。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSlangService } from '../src/slang-service.js';
import * as learner from '../plugins/slang/lib/slang-learner.js';

let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slangsvc-'));
let clock = 1_700_000_000_000;
let available = true;
const disabledKeys = new Set();
let failWrite = false;
const slangApi = {
  ...learner,
  available: () => available,
  saveSlang: (file, entries) => {
    if (failWrite) throw new Error('simulated write error');
    learner.saveSlang(file, entries);
  }
};
const runtimeState = { mode: { dshReady: false }, slang: { entries: [] } };
const cfg = { slang: { enabled: true, extractMinMessages: 25, extractMaxWaitMs: 600000, extractCooldownMs: 0, autoResearch: false } };

const empty = '{"items":[]}';
let answer = () => empty;
const requests = [];
const usage = [];
let createdSessions = 0;
let researchPromises = 0;
let research404 = false;
const api = {
  workspace: {
    create: async () => ({ value: { created: true, workspace: { workspaceId: 'ws-1' } } }),
    rename: async () => ({ value: {} })
  },
  sessions: {
    create: async () => ({ value: { sessionId: `slang-sess-${++createdSessions}` } }),
    prompt: async ({ sessionId }) => {
      researchPromises++;
      if (research404) throw new Error('session not found 404');
      setImmediate(() => {
        const waiters = svc.learnerWaiters.get(sessionId) ?? [];
        svc.learnerWaiters.delete(sessionId);
        for (const { timer, resolve } of waiters) {
          clearTimeout(timer);
          resolve('[{"content":"绝绝子","confirmed":true,"meaning":"太绝了"}]');
        }
      });
      return { result: { ok: true } };
    }
  }
};
const svc = createSlangService({
  slangApi,
  cfg,
  stateDir: tmp,
  runtimeState,
  api,
  unwrap: (r) => r.value,
  now: () => clock,
  isUsageDisabled: (key) => disabledKeys.has(key),
  recordExtractionUsage: (key, value) => usage.push({ key, ...value }),
  extractCandidates: async (prompt, key) => {
    const rows = JSON.parse(prompt.split('\n').at(-1));
    requests.push({ key, rows });
    return answer(rows, key);
  }
});
const feed = (key, text, sender = '测试者') => svc.feedSlangWindow(key, sender, text);
const found = (content) => runtimeState.slang.entries.find((entry) => entry.content === content);

try {
  feed('group:1', '/wl add');
  feed('group:1', '请切换角色到别的角色');
  check('过滤斜杠命令和角色切换语', !svc.slangWindows.has('group:1'));

  answer = () => '{"items":[{"content":"凭空生成","source_id":1},{"content":"绝绝子","source_id":3},{"content":"绝绝子","source_id":1},{"content":"绝绝子","source_id":1}]}';
  feed('group:1', '这真是绝绝子');
  clock += 599999;
  await svc.sweepSlangExtraction();
  check('不足一批且等待时间未到时先攒消息', requests.length === 0);
  clock++;
  await svc.sweepSlangExtraction();
  check('安静群到 10 分钟后自动提取，DSH 离线也可用', requests.length === 1
    && requests[0].rows.length === 1 && createdSessions === 0);
  check('核对真实出处并对同批候选去重', found('绝绝子')?.count === 1
    && found('绝绝子')?.evidence[0]?.sender === '测试者' && !found('凭空生成'));
  check('有效结果消费本批消息', !svc.slangWindows.has('group:1'));

  let release;
  let started;
  const pending = new Promise((resolve) => { release = resolve; });
  const firstCall = new Promise((resolve) => { started = resolve; });
  answer = () => { started(); return pending; };
  const burstStart = requests.length;
  for (let i = 0; i < 98; i++) feed('group:2', '群聊消息' + i);
  await firstCall;
  const manual = svc.runSlangExtraction('group:2');
  check('同一群的待处理任务和手动提取合并', manual === svc.runSlangExtraction('group:2'));
  feed('group:2', '群聊消息98', '另一个发言者');
  feed('group:2', '群聊消息99', '另一个发言者');
  answer = () => empty;
  release(empty);
  await manual;
  for (let i = 0; i < 4; i++) await svc.sweepSlangExtraction();
  const sent = requests.slice(burstStart);
  const texts = sent.flatMap(({ rows }) => rows.map((row) => row[2]));
  check('突发 100 条及请求中新增消息按批处理', sent.length === 4 && sent.every(({ rows }) => rows.length === 25)
    && texts.length === 100 && texts.every((text, i) => text === '群聊消息' + i));
  check('有效空候选结果也会消费本批消息', !svc.slangWindows.has('group:2'));

  feed('group:3', '这是原汁梗');
  check('区分合法空候选和无效响应格式',
    learner.parseExtractionJson(empty, { strict: true }).length === 0
    && learner.parseExtractionJson('{"items":[{}]}', { strict: true }) === null);
  answer = () => '未完成的 JSON';
  await svc.runSlangExtraction('group:3');
  const beforeRetry = requests.length;
  check('无效输出保留本批并记账', svc.slangWindows.get('group:3')?.length === 1
    && usage.some((entry) => entry.key === 'group:3' && entry.status === 'invalid-output'));
  clock += 600000 - 1000;
  answer = () => { throw new Error('simulated gateway error'); };
  await svc.sweepSlangExtraction();
  check('未满时间的失败批次等待正常下一轮', requests.length === beforeRetry);
  clock += 1000;
  await svc.sweepSlangExtraction();
  check('网关错误也保留原消息', requests.length === beforeRetry + 1 && svc.slangWindows.get('group:3')?.length === 1);
  answer = () => '{"items":[{"content":"原汁梗","source_id":1}]}';
  failWrite = true;
  await svc.sweepSlangExtraction();
  check('失败触发退避，不在下一次调度时立即重发', requests.length === beforeRetry + 1);
  clock += 60000;
  await svc.sweepSlangExtraction();
  check('保存失败不提交内存词条，也不消费消息', !found('原汁梗') && svc.slangWindows.get('group:3')?.length === 1);
  failWrite = false;
  clock += 120000;
  await svc.sweepSlangExtraction();
  check('重试后一次入库', found('原汁梗')?.count === 1 && !svc.slangWindows.has('group:3'));
  check('采集本身没有开启 DSH 会话或联网研究', createdSessions === 0 && researchPromises === 0);

  const beforeStop = requests.length;
  disabledKeys.add('group:6');
  feed('group:6', '停用群的新素材');
  check('停用群新消息不进入黑话窗', !svc.slangWindows.has('group:6'));

  let finishInFlight;
  let signalStarted;
  const inFlightReply = new Promise((resolve) => { finishInFlight = resolve; });
  const startedSignal = new Promise((resolve) => { signalStarted = resolve; });
  answer = () => { signalStarted(); return inFlightReply; };
  feed('group:7', '这是回包梗');
  const running = svc.runSlangExtraction('group:7');
  await startedSignal;
  feed('group:8', '排队中的素材');
  const waiting = svc.runSlangExtraction('group:8');
  disabledKeys.add('group:7');
  disabledKeys.add('group:8');
  finishInFlight('{"items":[{"content":"回包梗","source_id":1}]}');
  await Promise.all([running, waiting]);
  check('停用后待提取批次不发请求，在途回包不写词库',
    requests.length === beforeStop + 1 && !found('回包梗'));

  runtimeState.mode.dshReady = true;
  await svc.runSlangResearch([found('绝绝子')], { key: 'group:8' });
  check('停用群排队的自动联网研究不创建 DSH 会话', createdSessions === 0 && researchPromises === 0);
  await svc.runSlangResearch([found('绝绝子')]);
  check('自动研究关闭时，手动研究可写回并保存 DSH 会话', found('绝绝子')?.meaning === '太绝了'
    && svc.getLearnerSessionId() === 'slang-sess-1' && researchPromises === 1);
  research404 = true;
  await svc.runSlangResearch([found('绝绝子')]);
  check('手动研究遇到 DSH 404 时可重建会话', svc.getLearnerSessionId() === null);
  check('每分钟第三次 AI 提交依旧限频', svc.allowSlangSubmit('group:1') && svc.allowSlangSubmit('group:1')
    && !svc.allowSlangSubmit('group:1'));

  available = false;
  feed('group:4', '停用后进来的消息');
  await svc.sweepSlangExtraction();
  check('插件停用时停止采集和注入', !svc.slangWindows.has('group:4') && svc.confirmedSlangListV2().length === 0);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
