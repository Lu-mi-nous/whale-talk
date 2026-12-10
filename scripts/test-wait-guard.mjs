import { createEventHarness, sessionEvent, assistantMessage, turnEnd } from './helpers/dsh-event-harness.mjs';
// qq_wait_for_messages 防卡死回归测试。
//
// 背景（2026-10-23 group:9100000001 实测）：
//   - 单回合连续 6 次 wait，单次 107~245s，累计 20m56s，整个 turn 跑了 24 分钟；
//   - 期间所有新消息都记成「会话繁忙」，群友的 @ 和 B 站卡片全排队；
//   - 只保留 seq 的 pendingWakeReasons 触发消息正文随后被 30 条未读挤出，模型无法补答。
// 这组测试锁住四个硬约束：单次时长、单回合次数、静默窗口、待回复消息快照。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConsoleSource } from './lib/console-src.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const socialStateSrc=fs.readFileSync(path.join(ROOT,'src/pipeline/social-state.js'),'utf8');
const replyTargetSrc=fs.readFileSync(path.join(ROOT,'src/pipeline/reply-target.js'),'utf8');
const wakeSrc = fs.readFileSync(path.join(ROOT, 'src', 'pipeline', 'wake.js'), 'utf8');
const consoleServer = readConsoleSource();

let pass = 0;
let fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}`); }
}

console.log('── wait 单次与单回合上限（bridge 常量接线已归入 test-bridge-wiring）──');
check('超限返回 forceWrapUp', /sendWaitWrapUp\(why\)/.test(consoleServer) && /forceWrapUp: true/.test(consoleServer));
check('单次 wait 有绝对截止，不再 timeout+maxQuiet 无限延长',
  /const waitDeadline = start \+ timeoutMs \+ quietMs \+ 1000;/.test(consoleServer)
  && /Date\.now\(\) < waitDeadline/.test(consoleServer)
  && !/timeoutMs \+ maxQuietMs \+ 5000/.test(consoleServer));

console.log('── 繁忙期间待回复消息保真 ──');
{
  const h = createEventHarness({ mode: 'whale' });
  const st = h.deps.getSocialV2State('group:1');
  st.pendingWakeReasons = [{ reason: 'atMention', seq: 9, snapshot: { seq: 9, text: '漏看的原话' } }];
  await h.turn(1);
  check('回合结束把快照交给下一次唤醒', st.pendingWakeMessage?.text === '漏看的原话'
    && h.get('scheduleWake')[0]?.[2] === 'atMention' && st.pendingWakeReasons.length === 0);
}
check('唤醒提示显式列出漏看消息', /(?:此前繁忙期间漏看的消息|本轮触发消息：)/.test(wakeSrc));
check('快照持久化 save/load 成对', (socialStateSrc.match(/pendingWakeMessage:/g) || []).length >= 2);

console.log('── 活跃群沉睡前死锁 ──');
check('已发言超过宽限后不再要求连续静默', /now - lastReply >= graceMs/.test(socialStateSrc));
check('preSleepWaitBlockedV2 接收会话 key', /function preSleepWaitBlockedV2\(st, key = ''\)/.test(socialStateSrc) && /preSleepWaitBlockedV2\(st, key\)/.test(consoleServer));
check('唤醒提示明确发言后结束回合', /【回合收尾】/.test(wakeSrc) && /不要再调用 qq_wait_for_messages 守候/.test(wakeSrc));
check('引用目标被 recent 挤出时从 journal 兜底', /从完整日志找回 seq=/.test(replyTargetSrc) && /loadContextMessages\(STATE_DIR, journalKey/.test(replyTargetSrc));
check('单回合上限可配置', /waitCfg\.turnMaxCount/.test(consoleServer) && /waitCfg\.turnMaxMs/.test(consoleServer));
check('发言后收尾宽限可配置', /preSleepReplyGraceMs/.test(socialStateSrc));

if (fail) {
  console.error(`\n❌ ${pass} 通过 / ${fail} 失败`);
  process.exit(1);
}
console.log(`\n✅ ${pass} 通过 / 0 失败`);
