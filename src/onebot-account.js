import { SnowLumaWebSocketClient } from '@snowluma/sdk';
import { CONFIG_DEFAULTS } from './config-defaults.js';

const VERIFY_TIMEOUT_MS = 5000;
const ACCOUNT_ID = /^[1-9]\d*$/;

function accountId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && ACCOUNT_ID.test(value)) return value;
  return '';
}

function assertLoginAccount(response, expected, transport) {
  const actual = accountId(response?.data?.user_id);
  if (response?.status !== 'ok' || response.retcode !== 0 || !actual) {
    throw new Error(`OneBot ${transport} 未返回有效的登录 QQ 号`);
  }
  if (actual !== expected) {
    throw new Error(`OneBot ${transport} 账号不匹配（期望尾号 ${expected.slice(-4)}，实际 ${actual.slice(-4)}）`);
  }
}

/** 将收发限制在本次 WebSocket 连接核验过的 QQ 账号。 */
export class AccountBoundOneBotClient extends SnowLumaWebSocketClient {
  #expected;
  #httpBase;
  #authorization;
  #fetch;
  #log;
  #connection = null;

  constructor(settings, { reconnect = true, webSocket, fetchImpl = globalThis.fetch, log = () => {} } = {}) {
    super({ url: settings.wsUrl, accessToken: settings.accessToken || undefined, reconnect, webSocket });
    const { expectedSelfId = '' } = settings;
    if (expectedSelfId !== '' && (typeof expectedSelfId !== 'string' || !ACCOUNT_ID.test(expectedSelfId))) {
      throw new Error('snowluma.expectedSelfId 必须是完整 QQ 号字符串，或为空字符串');
    }
    this.#expected = expectedSelfId;
    this.#httpBase = String(settings.httpUrl || CONFIG_DEFAULTS.snowluma.httpUrl).replace(/\/+$/, '');
    this.#authorization = settings.accessToken ? `Bearer ${settings.accessToken}` : '';
    this.#fetch = fetchImpl;
    this.#log = log;

    if (!this.#expected) return;
    this.on('open', () => this.#beginVerification());
    this.on('close', () => this.#endVerification());
    this.use(async (event, context, next) => {
      const connection = this.#connection;
      if (accountId(event.self_id) !== this.#expected || !await this.#isVerified(connection)) {
        context.stopPropagation();
        return;
      }
      await next();
    });
  }

  #endVerification() {
    this.#connection?.controller.abort();
    this.#connection = null;
  }

  #beginVerification() {
    this.#endVerification();
    const controller = new AbortController();
    this.#connection = { controller, verified: this.#verifyConnection(controller.signal) };
  }

  async #verifyConnection(connectionSignal) {
    const probes = new AbortController();
    const signal = AbortSignal.any([connectionSignal, probes.signal, AbortSignal.timeout(VERIFY_TIMEOUT_MS)]);
    try {
      await Promise.all([
        this.#verifyHttp(signal),
        super.request('get_login_info', {}, { signal }).then((response) => {
          assertLoginAccount(response, this.#expected, 'WebSocket');
        })
      ]);
      connectionSignal.throwIfAborted();
      this.#log(`OneBot HTTP / WebSocket 账号校验通过（尾号 ${this.#expected.slice(-4)}）`);
      return true;
    } catch (error) {
      if (!connectionSignal.aborted) this.#log(`OneBot 账号校验失败，收发已暂停（${error.message}）`);
      return false;
    } finally {
      probes.abort();
    }
  }

  async #verifyHttp(signal) {
    const response = await this.#fetch(`${this.#httpBase}/get_login_info`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.#authorization ? { authorization: this.#authorization } : {})
      },
      body: '{}',
      redirect: 'error',
      signal
    });
    if (!response.ok) throw new Error(`OneBot HTTP 登录查询失败（HTTP ${response.status}）`);
    assertLoginAccount(await response.json(), this.#expected, 'HTTP');
  }

  async #isVerified(connection) {
    return Boolean(connection && await connection.verified &&
      connection === this.#connection && !connection.controller.signal.aborted && this.isConnected);
  }

  async #requireVerifiedConnection() {
    const connection = this.#connection;
    if (!await this.#isVerified(connection)) throw new Error('OneBot 账号尚未通过校验，收发已暂停');
    return connection;
  }

  async request(action, params, options) {
    if (!this.#expected) return super.request(action, params, options);
    const { controller } = await this.#requireVerifiedConnection();
    const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    signal.throwIfAborted();
    return super.request(action, params, { ...options, signal });
  }

  async fetchOneBot(url, init) {
    if (!this.#expected) return this.#fetch(url, init);
    const connection = await this.#requireVerifiedConnection();
    const headers = new Headers(init?.headers);
    if (!String(url).startsWith(`${this.#httpBase}/`) || (headers.get('authorization') || '') !== this.#authorization) {
      throw new Error('OneBot HTTP 配置已变化，请重启桥接以校验新连接');
    }
    const signal = init?.signal ? AbortSignal.any([connection.controller.signal, init.signal]) : connection.controller.signal;
    try {
      // HTTP 端口可能独立重启，在真正执行动作前再核对一次。
      await this.#verifyHttp(AbortSignal.any([signal, AbortSignal.timeout(VERIFY_TIMEOUT_MS)]));
    } catch (error) {
      if (!signal.aborted && connection === this.#connection && this.isConnected) this.#beginVerification();
      throw error;
    }
    signal.throwIfAborted();
    return this.#fetch(url, { ...init, redirect: 'error', signal });
  }

  close(code, reason) {
    this.#endVerification();
    super.close(code, reason);
  }
}
