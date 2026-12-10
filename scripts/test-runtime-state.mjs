// 桥接运行态（src/bridge/runtime-state.js）行为测试。
//
// 锁住：领域分组默认值、实例隔离、live 同源（控制台写入立即被业务读到）。
import { createBridgeRuntimeState } from '../src/bridge/runtime-state.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const state = createBridgeRuntimeState();
check('默认运行模式为 whale', state.mode.current === 'whale' && state.mode.last === 'whale');
check('默认 DSH 未就绪', state.mode.dshReady === false);
check('默认好友缓存为空', state.access.friendIds instanceof Set && state.access.friendIds.size === 0);
check('默认好友缓存时间戳/加载态为空', state.access.friendIdsAt === 0 && state.access.friendListLoading === null);
check('默认群名缓存为空', state.context.nameCache.groups instanceof Map
  && state.context.nameCache.privates instanceof Map && state.context.nameCache.at === 0);
check('默认黑话词库为空', Array.isArray(state.slang.entries) && state.slang.entries.length === 0);
check('默认引擎未启用', state.engines.asr === null && state.engines.tts === null);
check('默认无原生选择框占用', state.ui.pickPathBusy === false);
check('默认会话代际为 0', state.session.epoch === 0);
check('默认会话并发 Map 为空', state.session.promises instanceof Map && state.session.promises.size === 0);
check('默认插件运行时为空', state.plugins.runtime === null);
check('B 站运行态随组合创建', state.bili && state.bili.mem === null && state.bili.browsing === false);

const customCache = { groups: new Map([['1', '群一']]), privates: new Map(), at: 123 };
const custom = createBridgeRuntimeState({ mode: 'whale', contextNameCache: customCache });
check('可注入群名缓存', custom.context.nameCache === customCache);
check('可指定启动模式', createBridgeRuntimeState({ mode: 'whale' }).mode.current === 'whale');

const other = createBridgeRuntimeState();
state.access.friendIds.add('10001');
state.context.nameCache.groups.set('2', '群二');
state.slang.entries.push({ content: '绷不住' });
state.engines.tts = { fake: true };
check('实例之间互不影响', other.access.friendIds.size === 0
  && other.context.nameCache.groups.size === 0 && other.slang.entries.length === 0
  && other.engines.tts === null && other.session.promises.size === 0
  && other.plugins.runtime === null);

// 模拟控制台 live：读写的是同一个 runtimeState。
const live = {
  get currentMode() { return state.mode.current; },
  set currentMode(value) { state.mode.current = value; },
  get friendIds() { return state.access.friendIds; },
  set friendIds(value) { state.access.friendIds = value; },
  get ttsEngine() { return state.engines.tts; },
  set ttsEngine(value) { state.engines.tts = value; }
};
live.currentMode = 'whale';
live.friendIds = new Set(['20002']);
live.ttsEngine = { ready: true };
check('live 与业务同源', state.mode.current === 'whale'
  && state.access.friendIds.has('20002') && state.engines.tts?.ready === true);

console.log(`\n✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
