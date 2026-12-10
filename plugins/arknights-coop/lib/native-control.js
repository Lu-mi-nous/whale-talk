import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { lineChannel } from './line-channel.js';

const run = promisify(execFile);
const nativeDir = fileURLToPath(new URL('../native/', import.meta.url));
const script = name => path.join(nativeDir, name);
const powershell = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const psArgs = name => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script(name)];
const errors = {
  window: '找不到唯一的原生明日方舟窗口',
  busy: '已有本机游戏执行器，请使用或关闭原会话',
  foreground: '游戏已离开前台',
  integrity: '执行器和游戏的权限级别不同',
  'stale-frame': '动作所用画面已经过期',
  'window-changed': '点击区域或窗口已经变化',
  'capture-temporary': '游戏正在切换画面，暂时无法截图',
  interrupted: '操作被用户中断或窗口焦点变化',
  input: 'Windows 输入未完成'
};

function checked(line) {
  const [type, reason] = line.split('\t', 2);
  if (type === 'error') throw Object.assign(new Error(errors[reason] || '本地执行器拒绝请求'), { code: reason });
  return line;
}

function decodeFrame(line) {
  const fields = line.split('\t');
  if (fields.length !== 6 || fields[0] !== 'frame') throw new Error('Windows 执行器截图返回无效');
  const [frameId, capturedAt, width, height] = fields.slice(1, 5).map(Number);
  if (![frameId, capturedAt, width, height].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('Windows 执行器画面编号无效');
  }
  return { frameId, capturedAt, width, height, jpeg: fields[5] };
}

export async function buildNativeWorker({ signal } = {}) {
  if (process.platform !== 'win32') throw new Error('实机执行器需要 Windows');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qqb-arknights-worker-'));
  const exe = path.join(dir, 'QQBridge-Arknights-Worker.exe');
  const clean = async () => {
    await unlink(exe).catch(() => {});
    await rmdir(dir).catch(() => {});
  };
  try {
    const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    await run(compiler, [
      '/nologo', '/optimize+', '/platform:x64', '/target:winexe', '/reference:System.Drawing.dll',
      '/out:' + exe, script('GameInput.cs'), script('WindowCapture.cs')
    ], { windowsHide: true, timeout: 15_000, signal });
    const sha256 = createHash('sha256').update(await readFile(exe)).digest('hex');
    return { exe, sha256, clean };
  } catch (error) {
    await clean();
    if (signal?.aborted) throw signal.reason;
    throw new Error('无法编译 Windows 执行器，请检查 .NET Framework 编译器');
  }
}

export async function openNativeControl({ signal, keepOpen = false } = {}) {
  signal?.throwIfAborted();
  const binary = await buildNativeWorker({ signal });
  const id = `qqb-arknights-${randomUUID().replace(/-/g, '')}`;
  const server = net.createServer();
  const stop = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const approvalMs = keepOpen ? 300_000 : 75_000;
  const handshake = AbortSignal.any([lifetime, AbortSignal.timeout(approvalMs)]);
  let socket;
  let wire;
  let cleanup;
  const close = () => {
    if (cleanup) return cleanup;
    lifetime.removeEventListener('abort', close);
    stop.abort();
    socket?.destroy();
    server.close();
    // The elevated child releases the executable after the pipe is closed.
    cleanup = delay(350).then(binary.clean);
    return cleanup;
  };
  lifetime.addEventListener('abort', close, { once: true });
  try {
    const incoming = once(server, 'connection', { signal: handshake }).then(([client]) => {
      socket = client;
      wire = lineChannel(socket);
      server.close();
    });
    // Listen before the elevation prompt. Surface errors as soon as they occur.
    incoming.catch(() => {});
    const listening = once(server, 'listening', { signal: handshake });
    server.listen('\\\\.\\pipe\\' + id);
    await listening;
    const launching = run(powershell(), [
      ...psArgs('launch-input.ps1'), '-Worker', binary.exe,
      '-Sha256', binary.sha256, '-PipeName', id, '-ServerPid', String(process.pid),
      ...(keepOpen ? ['-KeepOpen'] : [])
    ], { windowsHide: true, timeout: approvalMs - 2000, signal: handshake }).catch(error => {
      if (handshake.aborted) throw handshake.reason;
      throw new Error('Windows 执行器未启动，请在本机确认 UAC', { cause: error });
    });
    await Promise.all([incoming, launching]);
    if (checked(await wire.receive(lifetime, 4000)) !== 'hello') throw new Error('未收到 Windows 执行器握手');
    socket.once('close', () => stop.abort(new Error('游戏执行器已退出')));
  } catch (error) {
    await close();
    throw error;
  }

  async function request(message) {
    lifetime.throwIfAborted();
    wire.write(message);
    return checked(await wire.receive(lifetime, 3500));
  }

  return {
    async capture() {
      return decodeFrame(await request('capture'));
    },
    async apply(frame, { from, to = null, face = null, holdMs = null, expiresAt = frame.capturedAt + (holdMs ? 2100 : face ? 2350 : 1500) }) {
      const points = face ? [from, to, face] : (to ? [from, to] : [from]);
      if ((face && !to) || (holdMs !== null && (to || face || !Number.isInteger(holdMs) || holdMs < 450 || holdMs > 1000))
        || !Number.isSafeInteger(expiresAt) || points.some(p =>
        !p || !Number.isSafeInteger(p.x) || !Number.isSafeInteger(p.y)
        || p.x < 2 || p.y < 2 || p.x >= frame.width - 2 || p.y >= frame.height - 2)) {
        throw new Error('识别到的游戏操作位置无效');
      }
      if (holdMs !== null) {
        return decodeFrame(await request(['hold', frame.frameId, expiresAt, from.x, from.y, holdMs].join('\t')));
      }
      const kind = face ? 'deploy' : (to ? 'drag' : 'click');
      const command = [kind, frame.frameId, expiresAt, ...points.flatMap(p => [p.x, p.y])].join('\t');
      if (await request(command) !== 'ok') throw new Error('Windows 执行器未确认输入');
    },
    signal: lifetime,
    close
  };
}

export function startLayoutReader() {
  const child = spawn(powershell(), psArgs('ocr-stream.ps1'), {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  const wire = lineChannel(child.stdout, child.stdin);
  child.on('error', wire.fail);
  return {
    async read(jpeg, signal, crops = [], probes = [], opts = {}) {
      const payload = { crops };
      if (probes.length) payload.probes = probes;
      if (opts?.grid) payload.grid = true;
      wire.write(JSON.stringify(payload) + '\t' + jpeg);
      const reply = JSON.parse(await wire.receive(signal, 6000));
      if (reply.error || !Array.isArray(reply.lines)) throw new Error('Windows 中文 OCR 无法识别游戏画面');
      return reply;
    },
    close() {
      child.stdin.end();
      if (child.exitCode === null) child.kill();
    }
  };
}
