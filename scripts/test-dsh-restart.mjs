// 回归测试：控制台「重启 DSH」功能（安全校验、并发锁、阶段推进与卡片声明）。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createDshRestarter, parseLocalDshTarget, resolveDshLauncher } from '../src/dsh-restart.js';
import { CORE_CARDS } from '../src/console/core-cards.js';
import { isAgentRouteAllowed } from '../src/console/agent-routes.js';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL  ${name}  ${error?.message || error}`);
  }
}

await check('只允许本机 DSH 地址，拒绝远程地址与非法 URL', () => {
  assert.equal(parseLocalDshTarget('http://127.0.0.1:3080').ok, true);
  assert.equal(parseLocalDshTarget('http://localhost:3080').port, 3080);
  assert.equal(parseLocalDshTarget('http://[::1]:3081').port, 3081);
  assert.equal(parseLocalDshTarget('https://10.0.0.5:3080').ok, false);
  assert.equal(parseLocalDshTarget('https://example.com:3080').ok, false);
  assert.equal(parseLocalDshTarget('not-a-url').ok, false);
});

await check('Windows 优先直跑 bin.js，其次回退 dsh.cmd，找不到返回 null', () => {
  const appData = 'C:\\Users\\you\\AppData\\Roaming';
  const binJs = path.win32.join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  const dshCmd = path.win32.join(appData, 'npm', 'dsh.cmd');

  const direct = resolveDshLauncher({
    platform: 'win32',
    env: { APPDATA: appData },
    execPath: 'node.exe',
    existsSync: (p) => p === binJs,
    path: path.win32
  });
  assert.equal(direct.command, 'node.exe');
  assert.deepEqual(direct.args, [binJs, 'web', '--no-open']);

  const fallback = resolveDshLauncher({
    platform: 'win32',
    env: { APPDATA: appData },
    execPath: 'node.exe',
    existsSync: (p) => p === dshCmd,
    path: path.win32
  });
  assert.equal(fallback.command, 'cmd.exe');
  assert.deepEqual(fallback.args, ['/c', dshCmd, 'web', '--no-open']);

  const missing = resolveDshLauncher({
    platform: 'win32',
    env: { APPDATA: appData },
    execPath: 'node.exe',
    existsSync: () => false,
    path: path.win32
  });
  assert.equal(missing, null);
});

await check('完整重启流程：同步清空就绪态与认证、防并发、完成后恢复 ready', async () => {
  const events = [];
  const live = { dshReady: true };
  let resetAuthCalls = 0;
  let tokenReadCalls = 0;
  let checkCalls = 0;
  const binJs = path.win32.join('C:\\AppData', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');

  const restarter = createDshRestarter({
    root: 'E:\\bridge',
    stateDir: 'E:\\bridge\\state',
    cfg: { dsh: { baseUrl: 'http://127.0.0.1:3080' } },
    api: { _resetAuth: () => { resetAuthCalls += 1; events.push('resetAuth'); } },
    live,
    ops: {
      checkDsh: async () => {
        checkCalls += 1;
        events.push(`checkDsh:${checkCalls}`);
        if (checkCalls >= 2) live.dshReady = true;
      }
    },
    fs: { existsSync: (p) => p === binJs },
    path: path.win32,
    platform: 'win32',
    env: { APPDATA: 'C:\\AppData' },
    execPath: 'node.exe',
    stopProcesses: async ({ port }) => {
      events.push(`stop:${port}`);
      return { stoppedDsh: [1001], stoppedMcp: [1002, 1003] };
    },
    waitPortFree: async (port) => { events.push(`waitFree:${port}`); return true; },
    spawnDsh: async ({ outLog }) => { events.push(`spawn:${outLog}`); return 2001; },
    waitPortOpen: async (port) => { events.push(`waitOpen:${port}`); return true; },
    readToken: () => {
      tokenReadCalls += 1;
      return tokenReadCalls >= 2 ? 'fresh-token' : '';
    },
    runEnsureProvider: async () => { events.push('ensureProvider'); return 'providers 正常'; },
    sleep: async () => {}
  });

  const first = restarter.restart();
  assert.equal(first.ok, true);
  assert.equal(first.restarting, true);
  assert.equal(live.dshReady, false);

  // 进行中禁止并发重入
  const dup = restarter.restart();
  assert.equal(dup.ok, false);
  assert.equal(dup.status, 409);

  // 尚未完成前 ready 必须为 false
  assert.equal(restarter.status().restarting, true);
  assert.equal(restarter.status().ready, false);

  await restarter.waitForDone();
  const st = restarter.status();
  assert.equal(st.restarting, false);
  assert.equal(st.dshReady, true);
  assert.equal(st.ready, true);
  assert.equal(st.error, '');
  assert.equal(resetAuthCalls, 2);
  assert.deepEqual(events, [
    'resetAuth',
    'stop:3080',
    'waitFree:3080',
    'spawn:E:\\bridge\\state\\dsh-web.out.log',
    'waitOpen:3080',
    'ensureProvider',
    'resetAuth',
    'checkDsh:1',
    'checkDsh:2'
  ]);
});

await check('启动超时时记录可读错误并退出 restarting 态', async () => {
  const live = { dshReady: true };
  const restarter = createDshRestarter({
    root: '/tmp/bridge',
    stateDir: '/tmp/bridge/state',
    cfg: { dsh: { baseUrl: 'http://127.0.0.1:3080' } },
    live,
    platform: 'linux',
    stopProcesses: async () => ({ stoppedDsh: [], stoppedMcp: [] }),
    waitPortFree: async () => true,
    spawnDsh: async () => 999,
    waitPortOpen: async () => false,
    sleep: async () => {}
  });
  assert.equal(restarter.restart().ok, true);
  await restarter.waitForDone();
  const st = restarter.status();
  assert.equal(st.restarting, false);
  assert.equal(st.ready, false);
  assert.match(st.error, /启动超时/);
});

await check('拒绝非本机 DSH 地址与缺失启动器，且 Agent 白名单不可访问', () => {
  const remote = createDshRestarter({ cfg: { dsh: { baseUrl: 'http://192.168.1.9:3080' } }, platform: 'linux' });
  const r1 = remote.restart();
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 400);

  const noLauncher = createDshRestarter({
    cfg: { dsh: { baseUrl: 'http://127.0.0.1:3080' } },
    platform: 'win32',
    env: { APPDATA: 'C:\\Missing' },
    fs: { existsSync: () => false }
  });
  const r2 = noLauncher.restart();
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 500);

  assert.equal(isAgentRouteAllowed('/api/dsh/restart', 'POST'), false);
  assert.equal(isAgentRouteAllowed('/api/dsh/status', 'GET'), false);
});

await check('桥接控制卡片（15）声明了重启 DSH 按钮与阶段恢复轮询', () => {
  const card = CORE_CARDS.find((c) => c.id === '15');
  assert.ok(card, '找不到桥接控制卡');
  const actions = card.sections.find((s) => s.type === 'actions')?.items || [];
  const btn = actions.find((a) => a.path === '/api/dsh/restart');
  assert.ok(btn, '桥接控制卡缺少重启 DSH 按钮');
  assert.equal(btn.label, '重启 DSH');
  assert.equal(btn.method, 'POST');
  assert.equal(btn.waitFor?.path, '/api/dsh/status');
  assert.equal(btn.waitFor?.readyField, 'ready');
  assert.equal(btn.waitFor?.errorField, 'error');
  assert.equal(btn.waitFor?.phaseField, 'phase');
  assert.equal(btn.reloadAfter, true);
});

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
