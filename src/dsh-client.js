// Node 环境的 DSH Web API 客户端（DSH 0.2.x 传输）。
//
// DSH 0.2 把旧的 `/api/<method>` 平铺 RPC 收口为：
//   - POST /api/<namespace>/<method>，body 是 client-request 信封；
//   - 一个已认证的 /api/remote.mux WebSocket 承载所有 Remote stream；
//   - 认证通过启动 URL 的 `?token=...` 换 `/connect` Cookie。
//
// 桥接上层仍沿用旧的 `api.sessions.prompt` / `api.events.mux` 形状；本文件负责
// 把旧接口映射到新传输，避免 DshEventPump 与 bridge 业务代码跟着协议重写。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TOKEN_FILE = path.join(ROOT, 'state', 'dsh-web.out.log');
const SESSION_EVENT_TYPES = new Set([
  'turn/start', 'turn/end', 'assistant/message', 'assistant/chunk', 'tool/call', 'tool/result',
  'compaction/summary', 'compaction/end', 'compaction/start', 'approval/asked', 'approval/decided',
  'request/header', 'request/context'
]);

function wsUrlOf(baseUrl, pathname) {
  const u = new URL(pathname, baseUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

function oldFailure(code, message, details = {}) {
  return { result: { ok: false, error: { code, message, details } } };
}

function oldSuccess(value) {
  return { result: { ok: true, value } };
}

/** 从 DSH 启动输出里取最后一个 `dsh web: ...?token=...`。 */
export function readDshLaunchToken(file = DEFAULT_TOKEN_FILE) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const matches = [...text.matchAll(/dsh web:\s*(\S+)/g)];
    const last = matches.at(-1)?.[1] || '';
    if (!last) return '';
    return new URL(last).searchParams.get('token') || '';
  } catch {
    return '';
  }
}

/**
 * DSH 0.2 Web 客户端。
 *
 * `tokenFile` 由启动脚本写入；也支持环境变量 `DSH_WEB_TOKEN` / `DSH_WEB_LOG`。
 * `setSessionProvider(fn)` 由 bridge 注入当前 reverse 映射，事件泵据此按需
 * 打开每个 DSH session 的 session/follow 流。
 */
export class NodeApiClient {
  constructor(baseUrl, timeoutMs = 120000, opts = {}) {
    this.baseUrl = String(baseUrl ?? 'http://127.0.0.1:3080').replace(/\/+$/, '');
    this.timeoutMs = Number(timeoutMs) || 120000;
    this.tokenFile = opts.tokenFile || process.env.DSH_WEB_LOG || DEFAULT_TOKEN_FILE;
    this.staticToken = opts.token || process.env.DSH_WEB_TOKEN || '';
    // keepAlive=false 只给一次性 CLI（切模型/链路脚本）用：undici 的 keep-alive
    // 套接字会让 Node 进程永远不退出（fetch 完成后还挂在事件循环里）。
    // 桥接是长寿命进程，保持默认 true，避免每轮多一次 TCP 握手。
    this.keepAlive = opts.keepAlive !== false;
    this._cookie = '';
    this._socket = null;
    this._authPromise = null;
    this._listeners = new Set();
    this._streamSeq = 0;
    this._sessionProvider = null;
    this._knownSessions = new Set();
    this._newSessions = new Set();
    this._pendingQuestions = new Map();
  }

  setSessionProvider(fn) {
    this._sessionProvider = typeof fn === 'function' ? fn : null;
  }

  _token() {
    return this.staticToken || readDshLaunchToken(this.tokenFile);
  }

  _resetAuth() {
    this._cookie = '';
    try { this._socket?.close(); } catch {}
    this._socket = null;
    for (const listener of this._listeners) {
      try { listener({ kind: 'close' }); } catch {}
    }
  }

  /** 关闭 mux/会话跟随连接；脚本调用后可以干净退出，不会触发 Node WebSocket 析构断言。 */
  close() {
    this._cookie = '';
    this._authPromise = null;
    try { this._socket?.close(); } catch {}
    this._socket = null;
    this._listeners.clear();
    this._pendingQuestions.clear();
  }

  /**
   * 一次性 CLI 的退出前收尾：关闭连接并**等 close 事件**。
   * 只调 close() 就立刻 process.exit() 时，Windows 上会在 libuv 析构阶段
   * 触发 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`（实测退出码 127）。
   */
  async shutdown(timeoutMs = 1000) {
    const ws = this._socket;
    this._cookie = '';
    this._authPromise = null;
    this._listeners.clear();
    this._pendingQuestions.clear();
    if (!ws) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      ws.addEventListener('close', () => { clearTimeout(timer); resolve(); }, { once: true });
      try {
        ws.close();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    if (this._socket === ws) this._socket = null;
  }

  async _authenticate() {
    if (this._socket?.readyState === 1 && this._cookie) return this._socket;
    if (this._authPromise) return this._authPromise;
    this._authPromise = (async () => {
      const token = this._token();
      if (!token) throw new Error(`DSH 启动令牌缺失：请让 DSH 输出写入 ${this.tokenFile}（dsh web: ...?token=...）`);
      const res = await fetch(`${this.baseUrl}/connect?token=${encodeURIComponent(token)}&interactions=answer`, {
        redirect: 'manual',
        headers: this.keepAlive ? undefined : { connection: 'close' },
        signal: AbortSignal.timeout(15000)
      });
      if (res.status !== 302) {
        throw new Error(`DSH /connect 失败：HTTP ${res.status}（token 可能已过期，需重启 DSH/更新 ${this.tokenFile}）`);
      }
      const setCookies = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie') || ''];
      const cookie = setCookies
        .map((x) => String(x || '').split(';')[0])
        .filter(Boolean)
        .join('; ');
      if (!cookie) throw new Error('DSH /connect 没有返回认证 Cookie');
      const ws = new WebSocket(wsUrlOf(this.baseUrl, '/api/remote.mux'), { headers: { Cookie: cookie } });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('DSH remote.mux 连接超时')), 15000);
        const done = (fn) => (event) => { clearTimeout(timer); fn(event); };
        ws.addEventListener('open', done(resolve), { once: true });
        ws.addEventListener('error', done(() => reject(new Error('DSH remote.mux 连接失败'))), { once: true });
      });
      this._cookie = cookie;
      this._socket = ws;
      ws.addEventListener('message', (event) => this._onSocketMessage(event));
      ws.addEventListener('close', () => {
        if (this._socket === ws) this._socket = null;
        this._cookie = '';
        for (const listener of this._listeners) {
          try { listener({ kind: 'close' }); } catch {}
        }
      });
      ws.addEventListener('error', () => {});
      return ws;
    })().finally(() => { this._authPromise = null; });
    return this._authPromise;
  }

  _onSocketMessage(event) {
    let frame;
    try { frame = JSON.parse(String(event.data)); } catch { return; }
    for (const listener of this._listeners) {
      try { listener({ kind: 'frame', frame }); } catch {}
    }
  }

  _send(frame) {
    if (this._socket?.readyState === 1) this._socket.send(JSON.stringify(frame));
  }

  async _call(method, args, retry = true) {
    await this._authenticate();
    const rpcId = crypto.randomUUID();
    const res = await fetch(`${this.baseUrl}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Cookie: this._cookie,
        ...(this.keepAlive ? {} : { connection: 'close' })
      },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (res.status === 401 && retry) {
      this._resetAuth();
      return this._call(method, args, false);
    }
    if (!res.ok) throw new Error(`DSH ${method} 传输失败：HTTP ${res.status}`);
    const json = await res.json();
    if (!json || typeof json !== 'object' || !json.result) throw new Error(`DSH ${method} 返回了无效信封`);
    return json;
  }

  async _streamOnce(endpoint, args, timeoutMs = 15000) {
    await this._authenticate();
    const streamId = `once-${++this._streamSeq}-${crypto.randomUUID().slice(0, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._listeners.delete(listener);
        this._send({ type: 'cancel', streamId });
        reject(new Error(`DSH ${endpoint} 流打开超时`));
      }, timeoutMs);
      const listener = ({ kind, frame }) => {
        if (kind === 'close') {
          clearTimeout(timer);
          this._listeners.delete(listener);
          reject(new Error(`DSH ${endpoint} 流已断开`));
          return;
        }
        if (frame?.streamId !== streamId) return;
        if (frame.type === 'item') {
          clearTimeout(timer);
          this._listeners.delete(listener);
          this._send({ type: 'cancel', streamId });
          resolve(frame.value);
        } else if (frame.type === 'error') {
          clearTimeout(timer);
          this._listeners.delete(listener);
          reject(new Error(`DSH ${endpoint}：${frame.error?.message || frame.error?.code || '流错误'}`));
        }
      };
      this._listeners.add(listener);
      this._send({ type: 'open', streamId, endpoint, payload: { args } });
    });
  }

  _workspaceValue(json) {
    // DSH 0.2 返回 { workspace: {...}, created }；bridge 需要用
    // wsValue.workspace.workspaceId，不能把 workspace 层拍平。
    return json;
  }

  // ── 旧 bridge 依赖的具名接口（DSH 0.2 适配）────────────────────────────
  get workspace() {
    const self = this;
    return {
      async create({ path: dir } = {}) {
        const json = await self._call('workspace/create', { request: { path: String(dir || '') } });
        return self._workspaceValue(json);
      },
      async rename({ workspaceId, title } = {}) {
        return self._call('workspace/rename', { request: { workspaceId, title: String(title || '') } });
      },
      async archiveSession({ sessionId } = {}) {
        return self._call('workspace/archiveSession', { request: { sessionId } });
      },
      async delete({ workspaceId } = {}) {
        return self._call('workspace/delete', { request: { workspaceId } });
      },
      async list() {
        try {
          const frame = await self._streamOnce('workspace/follow', {});
          const value = frame?.type === 'baseline' ? frame.value : null;
          if (!value) return oldFailure('DSH_WORKSPACE_BASELINE', 'workspace/follow 没有返回 baseline');
          return oldSuccess(value);
        } catch (error) {
          return oldFailure('DSH_WORKSPACE_LIST', String(error?.message || error));
        }
      }
    };
  }

  get sessions() {
    const self = this;
    return {
      async create({ cwd, workspaceId, agentPreset, sessionId } = {}) {
        const request = {};
        if (workspaceId) request.workspaceId = workspaceId;
        else if (cwd) request.cwd = cwd;
        if (agentPreset) request.agentPreset = agentPreset;
        if (sessionId) request.sessionId = sessionId;
        const json = await self._call('session/create', { request });
        if (json?.result?.ok && json.result.value?.sessionId) {
          self._knownSessions.add(json.result.value.sessionId);
          self._newSessions.add(json.result.value.sessionId);
        }
        return json;
      },
      async prompt({ sessionId, mode = 'queue', content = [], ...rest } = {}) {
        return self._call('session/prompt', {
          request: {
            requestId: crypto.randomUUID(),
            sessionId,
            mode,
            content,
            clientTimeZone: 'Asia/Shanghai',
            ...rest
          }
        });
      },
      async selectModel({ sessionId, ...selection } = {}) {
        return self._call('session/selectModel', { request: { sessionId, ...selection } });
      },
      async cancel({ sessionId } = {}) {
        return self._call('session/cancel', { request: { sessionId } });
      },
      async list() {
        return self._call('session/list', { _request: {} });
      }
    };
  }

  get settings() {
    const self = this;
    return {
      async describe() {
        return self._call('settings/describe', {});
      },
      /** 按路径改一个设置命名空间（DSH 0.2：POST /api/settings/mutate，args 具名）。 */
      async mutate(ns, ops, expectedRevision) {
        return self._call('settings/mutate', { ns, ops, expectedRevision });
      },
      /** 整体 patch 一个设置命名空间（DSH 0.2：POST /api/settings/update）。 */
      async update(ns, patch, expectedRevision) {
        return self._call('settings/update', { ns, patch, expectedRevision });
      }
    };
  }

  get host() {
    const self = this;
    return {
      async describe() {
        // DSH 0.2 没有旧 host.describe；用 settings/describe 做连接就绪探针，
        // 并把默认 provider/model 扁平化，兼容旧 self-test / e2e 调用方。
        const json = await self._call('settings/describe', {});
        const ns = json?.result?.value?.namespaces?.find((n) => n.ns === 'agent-default-model');
        if (json?.result?.ok && ns?.value) {
          json.result.value = { ...json.result.value, provider: ns.value.provider, model: ns.value.model };
        }
        return json;
      }
    };
  }

  get agentPresets() {
    const self = this;
    return {
      async list() {
        return self._call('agentPresets/list', {});
      }
    };
  }

  get events() {
    const self = this;
    return {
      async *mux(_payload = {}, signal, onOpen) {
        await self._authenticate();
        onOpen?.();
        const active = new Map(); // sessionId -> streamId
        const retryAt = new Map(); // sessionId -> earliest retry timestamp
        const queue = [];
        let wake = null;
        let ended = false;
        const push = (item) => { queue.push(item); wake?.(); wake = null; };

        const listener = ({ kind, frame }) => {
          if (kind === 'close') { ended = true; wake?.(); wake = null; return; }
          if (frame?.type === 'item' && active.size) {
            const sid = [...active.entries()].find(([, id]) => id === frame.streamId)?.[0];
            if (!sid) return;
            const value = frame.value || {};
            if (value.type === 'event' && value.event) {
              if (SESSION_EVENT_TYPES.has(value.event.type)) {
                push({ rpcId: crypto.randomUUID(), payload: { type: 'session/event', sessionId: sid, event: value.event } });
              }
              if (value.event.type === 'tool/call' && value.event.data?.name === 'ask_user_question') {
                try {
                  const args = JSON.parse(value.event.data.arguments || '{}');
                  const questions = Array.isArray(args.questions) ? args.questions : [];
                  const callId = value.event.data.callId;
                  if (callId && questions.length) {
                    self._pendingQuestions.set(String(callId), { sessionId: sid });
                    push({ rpcId: String(callId), payload: { type: 'question/requested', sessionId: sid, questions } });
                  }
                } catch { /* 参数不可读时交给工具结果处理 */ }
              }
            } else if (value.type === 'snapshot' && self._newSessions.has(sid)) {
              self._newSessions.delete(sid);
              for (const record of Array.isArray(value.records) ? value.records : []) {
                if (record?.type === 'event' && record.event) {
                  push({ rpcId: crypto.randomUUID(), payload: { type: 'session/event', sessionId: sid, event: record.event } });
                }
              }
            }
          } else if ((frame?.type === 'end' || frame?.type === 'error') && active.size) {
            for (const [sid, id] of active) {
              if (id === frame.streamId) {
                active.delete(sid);
                retryAt.set(sid, Date.now() + 3000);
                break;
              }
            }
          }
        };
        self._listeners.add(listener);
        try {
          while (!ended && !signal?.aborted) {
            const ids = new Set(self._sessionProvider ? self._sessionProvider() : [...self._knownSessions]);
            for (const sid of active.keys()) {
              if (!ids.has(sid)) {
                self._send({ type: 'cancel', streamId: active.get(sid) });
                active.delete(sid);
              }
            }
            for (const sid of ids) {
              if (!sid || active.has(sid) || (retryAt.get(sid) || 0) > Date.now()) continue;
              retryAt.delete(sid);
              const streamId = `follow-${++self._streamSeq}-${crypto.randomUUID().slice(0, 8)}`;
              active.set(sid, streamId);
              self._send({
                type: 'open',
                streamId,
                endpoint: 'session/follow',
                payload: { args: { request: { address: { kind: 'session', sessionId: sid }, maxMessages: 200 } } }
              });
            }
            while (queue.length) yield queue.shift();
            await new Promise((resolve) => {
              wake = resolve;
              setTimeout(resolve, 250);
            });
          }
        } finally {
          self._listeners.delete(listener);
          for (const streamId of active.values()) self._send({ type: 'cancel', streamId });
        }
      }
    };
  }

  async respond(message = {}) {
    const rpcId = String(message?.rpcId ?? '');
    const value = message?.result?.value || {};
    const pending = this._pendingQuestions.get(rpcId);
    if (!pending) return oldFailure('DSH_INTERACTION_UNSUPPORTED', '当前 DSH 0.2 未找到对应的提问；审批请沿用 DSH 设置策略');
    try {
      const answer = value?.answer || value;
      const json = await this._call('userQuestions/answer', {
        agentId: pending.sessionId,
        callId: rpcId,
        answer
      });
      if (json?.result?.ok) this._pendingQuestions.delete(rpcId);
      return json;
    } catch (error) {
      return oldFailure('DSH_QUESTION_ANSWER', String(error?.message || error));
    }
  }
}

/** 把 RpcResponse 的结果槽解出来；业务错误直接抛出。 */
export function unwrap(response, label) {
  if (response?.result?.ok) return response.result.value;
  const { code, message } = response?.result?.error || {};
  throw new Error(`${label} failed: ${code || 'UNKNOWN'}: ${message || 'unknown error'}`);
}

/** 在会话事件流里收集一次 turn 的 assistant 文本（按 turn 分组）。 */
export function createTurnCollector() {
  const turns = new Map();
  return {
    push(event) {
      if (event.type === 'turn/start') {
        turns.set(event.data.turn, { text: '' });
        return null;
      }
      if (event.type === 'assistant/chunk') return null;
      if (event.type === 'assistant/message') {
        let t = turns.get(event.data.turn);
        // 后加入的追流可能错过 turn/start（session/follow 只回放最近消息）；
        // 收到该回合的 assistant/message 时补建条目，否则 turn/end 永远无法收尾。
        if (!t) { t = { text: '' }; turns.set(event.data.turn, t); }
        for (const block of event.data.message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string') t.text += block.text;
        }
        return null;
      }
      if (event.type === 'turn/end') {
        const t = turns.get(event.data.turn);
        turns.delete(event.data.turn);
        if (!t) return null;
        return { turn: event.data.turn, reason: event.data.reason, text: t.text };
      }
      return null;
    },
    has(turn) {
      return turns.has(turn);
    }
  };
}

/** 从 assistant 消息的 ContentBlock[] 中提取纯文本。 */
export function blocksToText(content) {
  return (content ?? [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}
