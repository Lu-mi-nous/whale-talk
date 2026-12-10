import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDecisionGateHistory } from '../src/pipeline/decision-gate-history.js';

let pass = 0;
let fail = 0;
function check(name, ok) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-decision-history-'));
const file = path.join(tmp, 'samples.json');
const legacyLogFile = path.join(tmp, 'bridge.log');
let clock = Date.parse('2026-12-04T00:10:00Z');
const now = () => clock;
try {
  // 消息格式来自本机 bridge.log 的真实 [decisionGate] 日志，群号与错误内容已替换。
  fs.writeFileSync(legacyLogFile, [
    '00:05:00 [bridge] [decisionGate] 放行唤醒 group:99（anyMessage）：noul=0.90 >= 0.12（15ms）',
    '23:58:11 [bridge] [decisionGate] 跳过唤醒 group:1（anyMessage:detail）：noul=0.07 < 0.12（499ms）',
    '23:59:00 [bridge] [decisionGate] 调用失败，已 fail-open 放行 group:1（anyMessage）：请求超时',
    '23:59:59 [bridge] [inbound] [decisionGate] 放行唤醒 group:99（anyMessage）：noul=0.80 >= 0.12',
    '00:01:11 [bridge] [decisionGate] 放行唤醒 private:2（private）：noul=0.23 >= 0.12（91ms）',
    '00:01:12 [bridge] [decisionGate] 响应格式无效，已 fail-close 拦截 group:1（proactiveCheck）',
    '00:02:11 [bridge] [decisionGate] 放行唤醒 group:1（anyMessage）：noul=1.30 >= 0.12',
    '00:09:00 [bridge] 控制台已启动'
  ].join('\n'));
  fs.utimesSync(legacyLogFile, new Date(clock), new Date(clock - 60_000));

  const history = createDecisionGateHistory({ file, legacyLogFile, now });
  const recovered = history.recent();
  check('旧日志按 UTC 跨日回填，排除过期、非法评分与其他日志内容', recovered.length === 4
    && recovered[0].at === Date.parse('2026-12-03T23:58:11Z') && recovered[0].reason === 'anyMessage'
    && recovered[2].at === Date.parse('2026-12-04T00:01:11Z') && recovered[2].key === 'private:2');
  check('回填同时区分两种调用异常且不将异常计为评分', recovered[1]?.noul === null && recovered[1].allow === true
    && recovered[3]?.noul === null && recovered[3].allow === false);
  check('历史回填在首次新评估前已落盘', JSON.parse(fs.readFileSync(file, 'utf8')).items.length === 4);

  const sample = { at: clock, key: 'group:1', reason: 'anyMessage', noul: 0.12345, threshold: 0.12, allow: true };
  history.record(sample);
  fs.appendFileSync(legacyLogFile, '\n00:10:00 [bridge] [decisionGate] 放行唤醒 group:1（anyMessage）：noul=0.12 >= 0.12（15ms）');
  const reopened = createDecisionGateHistory({ file, legacyLogFile, now });
  check('重启后复用已落盘历史，原始精度保留且不重复回填', reopened.recent().length === 5
    && reopened.recent().at(-1).noul === sample.noul);

  clock += 24 * 3_600_000;
  check('滚动窗口包含恰好 24 小时的样本，并自动排除更早记录', reopened.recent().length === 1);
  clock += 1;
  check('静默期间无需产生新评分，过期样本也会退出统计', reopened.recent().length === 0);
  reopened.record({ ...sample, at: clock });
  check('新样本写入时清理磁盘过期历史', JSON.parse(fs.readFileSync(file, 'utf8')).items.length === 1);

  const memory = createDecisionGateHistory({ now });
  for (let i = 0; i < 625; i++) memory.record({ ...sample, at: clock - i * 1000 });
  check('24 小时内的评分超过 500 条仍完整保留', memory.recent().length === 625);

  const blockedPath = path.join(tmp, 'blocked.json');
  const retry = createDecisionGateHistory({ file: blockedPath, now });
  fs.mkdirSync(blockedPath);
  retry.record({ ...sample, at: clock });
  check('磁盘暂时不可写时保留当期内存样本', retry.recent().length === 1);
  fs.rmdirSync(blockedPath);
  retry.record({ ...sample, at: clock, noul: 0.5 });
  check('恢复写入后补记待写样本而且只写一次', createDecisionGateHistory({ file: blockedPath, now }).recent().length === 2);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
