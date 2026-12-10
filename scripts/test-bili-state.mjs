// B 站运行态（src/bridge/bili-state.js）行为测试。
//
// 目的：锁住「单一状态对象」语义——默认值、覆盖值、实例隔离，以及
// bridge / bili-runtime / 控制台 live 都读写同一对象（不再各自持有 let）。
import { createBiliRuntimeState } from '../src/bridge/bili-state.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const state = createBiliRuntimeState();
check('默认无观看记忆', state.mem === null);
check('默认无定时器', state.timer === null);
check('默认未在浏览', state.browsing === false);
check('默认时间戳为 0',
  state.lastBrowseAt === 0 && state.nextDelay === 0 && state.scheduledAt === 0 && state.lastShareAt === 0);
check('默认最近观看为空', state.lastWatch === null);
check('默认搜索关键词为空', state.lastSearchKeyword === '');
check('默认凭据为未初始化',
  state.auth?.cookie === '' && state.auth?.loaded === false && state.auth?.reason === '未初始化');

const overridden = createBiliRuntimeState({ mem: { liked: [] }, nextDelay: 1234, browsing: true });
check('覆盖值生效', overridden.mem?.liked?.length === 0 && overridden.nextDelay === 1234 && overridden.browsing === true);

const a = createBiliRuntimeState();
const b = createBiliRuntimeState();
a.auth.cookie = 'SESSDATA=test';
a.mem = { liked: ['BV1'] };
check('实例之间互不影响', b.auth.cookie === '' && b.mem === null);

// 模拟 bridge 与 console live 共用同一引用：console 侧写入后，调度器立即看到。
const live = {
  get biliMem() { return a.mem; },
  set biliMem(value) { a.mem = value; },
  get biliNextDelay() { return a.nextDelay; },
  set biliNextDelay(value) { a.nextDelay = value; }
};
live.biliMem = { liked: ['BV2'] };
live.biliNextDelay = 60000;
check('live 包装与状态对象同源', a.mem?.liked?.[0] === 'BV2' && a.nextDelay === 60000);

console.log(`\n✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
