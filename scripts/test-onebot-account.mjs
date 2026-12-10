import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AccountBoundOneBotClient } from '../src/onebot-account.js';
import { validateConfig } from '../src/config-schema.js';

// 使用 SnowLuma 的 get_login_info 响应与 OneBot v11 事件封包，账号为测试值。
const expected = '1234561534';
const other = '1234560656';
const httpBase = 'http://127.0.0.1:3000';
const envelope = (data) => ({ status: 'ok', retcode: 0, data });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture({ expectedSelfId = expected, httpId = expected, wsId = expected, reconnect = false } = {}) {
  const state = { httpId, wsId, delayHttpLogin: null };
  const sockets = [];
  const httpActions = [];
  const wsActions = [];
  const logs = [];
  class Socket extends EventEmitter {
    readyState = 0;

    constructor() {
      super();
      this.login = state.wsId;
      sockets.push(this);
      setImmediate(() => {
        if (this.readyState === 3) return;
        this.readyState = 1;
        this.emit('open');
      });
    }

    send(frame) {
      const { action, echo } = JSON.parse(frame);
      wsActions.push(action);
      const data = action === 'get_login_info' ? { user_id: this.login } : { accepted: true };
      queueMicrotask(() => this.emit('message', JSON.stringify({ ...envelope(data), echo })));
    }

    event(selfId) {
      this.emit('message', JSON.stringify({
        post_type: 'message', message_type: 'group', group_id: 10001,
        self_id: selfId, user_id: 10002, message: [{ type: 'text', data: { text: 'fixture' } }]
      }));
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close', { code: 1000 });
    }
  }

  const client = new AccountBoundOneBotClient({
    expectedSelfId, httpUrl: httpBase, wsUrl: 'ws://127.0.0.1:3001'
  }, {
    reconnect,
    webSocket: Socket,
    log: (message) => logs.push(message),
    fetchImpl: async (url, init) => {
      const action = new URL(url).pathname.slice(1);
      httpActions.push(action);
      const login = state.httpId;
      if (action === 'get_login_info' && state.delayHttpLogin) {
        const pending = state.delayHttpLogin;
        state.delayHttpLogin = null;
        await pending;
      }
      init?.signal?.throwIfAborted();
      return Response.json(envelope(action === 'get_login_info' ? { user_id: login } : { accepted: true }));
    }
  });
  return { client, state, sockets, httpActions, wsActions, logs };
}

let pass = 0;
let fail = 0;
async function check(name, options, run) {
  const net = fixture(options);
  try {
    await run(net);
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    fail += 1;
    console.error(`FAIL ${name}`, error);
  } finally {
    net.client.close();
  }
}

await check('匹配账号收发，丢弃其他账号与缺少 self_id 的事件', {}, async ({ client, sockets, httpActions, wsActions, logs }) => {
  const received = [];
  client.onGroupMessage((event) => received.push(event.self_id));
  client.onEvent((event) => received.push(`raw:${event.self_id}`));
  await client.connect();
  sockets[0].event(Number(expected));
  sockets[0].event(other);
  sockets[0].event(undefined);
  assert.deepEqual(await client.call('get_status'), { accepted: true });
  assert.equal((await client.fetchOneBot(`${httpBase}/send_group_msg`)).status, 200);
  await tick();
  assert.deepEqual(received, [Number(expected), `raw:${expected}`]);
  assert.deepEqual(httpActions, ['get_login_info', 'get_login_info', 'send_group_msg']);
  assert.deepEqual(wsActions, ['get_login_info', 'get_status']);
  assert.match(logs.join('\n'), /账号校验通过/);
});

for (const [transport, options] of [
  ['HTTP', { httpId: other }],
  ['WebSocket', { wsId: other }]
]) {
  await check(`${transport} 账号错误时同时拦截收发`, options, async ({ client, sockets, httpActions, wsActions, logs }) => {
    let received = false;
    client.onEvent(() => { received = true; });
    await client.connect();
    sockets[0].event(expected);
    await assert.rejects(client.call('send_group_msg'), /账号尚未通过校验/);
    await assert.rejects(client.fetchOneBot(`${httpBase}/send_group_msg`), /账号尚未通过校验/);
    assert.deepEqual(httpActions, ['get_login_info']);
    assert.deepEqual(wsActions, ['get_login_info']);
    assert.equal(received, false);
    assert.match(logs.join('\n'), new RegExp(`${transport} 账号不匹配`));
  });
}

await check('账号响应缺失时拒绝收发', { httpId: null }, async ({ client, logs }) => {
  await client.connect();
  await assert.rejects(client.call('get_status'), /账号尚未通过校验/);
  assert.match(logs.join('\n'), /未返回有效的登录 QQ 号/);
});

await check('重连重新核对账号，并在正确账号回归后恢复', {
  reconnect: { minDelayMs: 5, maxDelayMs: 5 }
}, async ({ client, sockets, state, wsActions }) => {
  await client.connect();
  await client.call('get_status');

  state.wsId = other;
  const wrongOpen = new Promise((resolve) => client.once('open', resolve));
  sockets[0].close();
  await wrongOpen;
  await assert.rejects(client.call('send_group_msg'), /账号尚未通过校验/);
  assert.deepEqual(wsActions, ['get_login_info', 'get_status', 'get_login_info']);

  state.wsId = expected;
  const correctOpen = new Promise((resolve) => client.once('open', resolve));
  sockets[1].close();
  await correctOpen;
  assert.deepEqual(await client.call('get_status'), { accepted: true });
});

await check('没有完成的旧连接校验不能放行新连接', {}, async ({ client, sockets, state, wsActions }) => {
  let release;
  state.delayHttpLogin = new Promise((resolve) => { release = resolve; });
  await client.connect();
  const previous = assert.rejects(client.call('send_group_msg'), /账号尚未通过校验/);
  state.wsId = other;
  sockets[0].close();
  await client.connect();
  release();
  await previous;
  await assert.rejects(client.call('send_group_msg'), /账号尚未通过校验/);
  assert.equal(wsActions.includes('send_group_msg'), false);
});

await check('HTTP 独立换号时阻止发送', {}, async ({ client, state, httpActions }) => {
  await client.connect();
  await client.call('get_status');
  state.httpId = other;
  await assert.rejects(client.fetchOneBot(`${httpBase}/send_group_msg`), /HTTP 账号不匹配/);
  await assert.rejects(client.call('send_group_msg'), /账号尚未通过校验/);
  assert.equal(httpActions.includes('send_group_msg'), false);
});

await check('HTTP 动作改用未经校验的地址或凭据时拒绝执行', {}, async ({ client, httpActions }) => {
  await client.connect();
  await assert.rejects(client.fetchOneBot('http://127.0.0.1:3002/send_group_msg'), /HTTP 配置已变化/);
  await assert.rejects(client.fetchOneBot(`${httpBase}/send_group_msg`, { headers: { authorization: 'Bearer other' } }), /HTTP 配置已变化/);
  assert.deepEqual(httpActions, ['get_login_info']);
});

await check('未配置绑定时沿用旧连接方式', { expectedSelfId: '', httpId: other, wsId: other }, async ({ client, httpActions, wsActions }) => {
  assert.deepEqual(await client.call('get_status'), { accepted: true });
  assert.equal((await client.fetchOneBot(`${httpBase}/send_group_msg`)).status, 200);
  assert.deepEqual(httpActions, ['send_group_msg']);
  assert.deepEqual(wsActions, ['get_status']);
});

await check('配置拒绝非法账号并允许旧配置', {}, async () => {
  assert.deepEqual(validateConfig({}).errors, []);
  assert.deepEqual(validateConfig({ snowluma: { expectedSelfId: expected } }).errors, []);
  for (const value of [' 1234561534 ', '1e9', '0', 1234561534, null]) {
    const report = validateConfig({ snowluma: { expectedSelfId: value } });
    assert.equal(report.errors[0]?.path, 'snowluma.expectedSelfId');
  }
});

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
