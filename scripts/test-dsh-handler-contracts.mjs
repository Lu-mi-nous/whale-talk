// R4.7-final-3：DshEvent handler-owned contracts 回归。
//
// 用 Proxy 记录每个 handler 工厂在装配时实际访问了哪些领域对象。
// 目标不是“模块文件名正确”，而是锁住：单个 handler 不再消费全部 8 领域，
// 新增依赖必须显式改测试里的事件契约。
import { createTurnStartHandler } from '../src/pipeline/dsh-handlers/turn-start.js';
import { createTurnFinishStateHandler } from '../src/pipeline/dsh-handlers/turn-finish-state.js';
import { createToolEventHandler } from '../src/pipeline/dsh-handlers/tool-events.js';
import { createContextEventHandler } from '../src/pipeline/dsh-handlers/context-events.js';
import { createAssistantOutputHandler } from '../src/pipeline/dsh-handlers/assistant-output.js';
import { createWakeLifecycleHandler } from '../src/pipeline/dsh-handlers/wake-lifecycle.js';
import { createBiliJudgeHandler } from '../src/pipeline/dsh-handlers/bili-judge.js';
import { createDisconnectHandler } from '../src/pipeline/dsh-handlers/disconnect.js';
import { createInteractionHandler } from '../src/pipeline/dsh-handlers/interaction.js';

const DOMAINS = ['runtime', 'social', 'context', 'metrics', 'tools', 'access', 'config', 'lifecycle'];

const cases = [
  ['turn-start', createTurnStartHandler, ['runtime', 'social', 'context', 'metrics', 'lifecycle'], ['startTurn']],
  ['turn-finish-state', createTurnFinishStateHandler, ['runtime', 'social', 'lifecycle'], ['beginFinish', 'consumeSilent']],
  ['tool-events', createToolEventHandler, ['runtime', 'tools', 'metrics', 'social', 'lifecycle'], ['handleToolCall', 'handleToolResult']],
  ['context-events', createContextEventHandler, ['context', 'metrics', 'lifecycle'], ['recordProcessed', 'handleCompaction', 'handleAssistantMessage', 'maybeRotate', 'recoverOverflow']],
  ['assistant-output', createAssistantOutputHandler, ['runtime', 'social', 'access', 'lifecycle'], ['computeFallback', 'handleCompleted', 'handleError', 'handleAborted', 'handleEmpty']],
  ['wake-lifecycle', createWakeLifecycleHandler, ['social', 'lifecycle'], ['wrapUp', 'flushPending', 'releaseOnError', 'retryToolProtocolError', 'clearToolErrorRetry']],
  ['bili-judge', createBiliJudgeHandler, ['runtime', 'lifecycle'], ['collectBiliJudge']],
  ['disconnect', createDisconnectHandler, ['runtime', 'social', 'metrics', 'lifecycle'], ['resetStreamTracking']],
  ['interaction', createInteractionHandler, ['runtime', 'access', 'social', 'lifecycle'], ['handleLearnerEvent', 'handleQuestion', 'handleApproval']]
];

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

console.log('── handler 装配面 ──');
for (const [name, factory, allowed, methods] of cases) {
  const accessed = new Set();
  const proxies = Object.fromEntries(DOMAINS.map((domain) => [
    domain,
    new Proxy({}, {
      get(target, prop) {
        if (typeof prop === 'string') accessed.add(domain);
        return target[prop];
      }
    })
  ]));
  // 每个工厂都拿到 8 个领域，能额外访问谁就会在 accessed 里暴露。
  const handler = factory(proxies);
  const extra = [...accessed].filter((d) => !allowed.includes(d));
  check(`${name} 不越过声明领域`, extra.length === 0, extra.length ? `越界：${extra.join(',')}` : `访问 ${[...accessed].sort().join(',')}`);
  check(`${name} 领域数 ≤5`, accessed.size <= 5, String(accessed.size));
  if (methods.length === 1 && (name === 'turn-start' || name === 'bili-judge')) {
    check(`${name} 方法齐全`, typeof handler === 'function');
  } else {
    check(`${name} 方法齐全`, methods.every((m) => typeof handler?.[m] === 'function'));
  }
}

console.log(`\n${fail ? '❌' : '✅'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
