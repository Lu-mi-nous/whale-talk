import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { normalizeTtsText, pruneTtsCache, wavDurationSec } from './tts.js';
import { normalizeCosyVoiceUrl, resolveCosyVoiceDelivery } from './voice-delivery.js';

const DEFAULT_CACHE = fileURLToPath(new URL('../state/tts-cache/', import.meta.url));
const LOCAL_SERVICE = process.platform === 'win32'
  ? fileURLToPath(new URL('../CosyVoice3/', import.meta.url))
  : null;
export const COSYVOICE_IDLE_MS = 2 * 60_000;
const START_POLL_MS = 350;

function localLaunchInfo(directory, apiUrl) {
  if (!directory || !apiUrl) return null;
  const url = new URL(apiUrl);
  const port = url.port || '80';
  if (url.hostname === '[::1]' || port === '0') return null;
  const python = path.join(directory, '.venv', 'Scripts', 'python.exe');
  const entry = path.join(directory, 'local_webui.py');
  try {
    if (fs.statSync(python).isFile() && fs.statSync(entry).isFile()) return { directory, python, entry, port };
  } catch {}
  return null;
}

export function createCosyVoiceEngine({
  getConfig, fetchImpl = globalThis.fetch, outDir = DEFAULT_CACHE,
  localDir = LOCAL_SERVICE, spawnImpl = spawn, idleMs = COSYVOICE_IDLE_MS
} = {}) {
  const apiUrl = normalizeCosyVoiceUrl(getConfig().cosyVoiceUrl);
  const launch = localLaunchInfo(localDir, apiUrl);
  const lifecycle = new AbortController();
  let remote = null;
  let reason = apiUrl ? '正在连接 CosyVoice3' : 'CosyVoice3 地址须为本机 HTTP 根地址';
  let queue = Promise.resolve();
  let child = null;
  let pending = 0;
  let idleTimer = null;

  const enabled = () => !lifecycle.signal.aborted && getConfig().enabled === true;
  const available = () => enabled() && Boolean(remote || launch);

  async function readHealth(requestSignal) {
    try {
      const response = await fetchImpl(apiUrl + '/api/tts/v1/status', {
        redirect: 'error',
        signal: AbortSignal.any([requestSignal, AbortSignal.timeout(2000)])
      });
      if (!response.ok) throw new Error('状态接口 HTTP ' + response.status);
      const status = await response.json();
      if (status?.service !== 'cosyvoice3' || status.ready !== true) throw new Error('服务状态无效');
      return { status, error: null };
    } catch (error) {
      return { status: null, error };
    }
  }

  function rememberHealth({ status, error }) {
    remote = status;
    reason = error ? '无法连接 CosyVoice3：' + (error.cause?.code || error.message) : '';
  }

  async function refreshHealth() {
    if (!apiUrl || !enabled()) return false;
    if (!child) {
      const health = await readHealth(lifecycle.signal);
      if (!child && enabled()) rememberHealth(health);
    }
    return enabled() && Boolean(remote);
  }

  function startOwned() {
    const process = spawnImpl(launch.python, [
      '-X', 'utf8', '-u', launch.entry, '--port', launch.port, '--bridge-managed'
    ], { cwd: launch.directory, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const owned = { process, stopping: false, error: '' };
    child = owned;
    const onExit = (error) => {
      owned.error = error;
      if (child === owned) {
        child = null;
        remote = null;
      }
    };
    process.once('error', (error) => onExit(`无法启动本机 CosyVoice3：${error.message}`));
    process.once('exit', (code, signal) => onExit(`本机 CosyVoice3 已退出（${signal ?? code}）`));
    process.stdin.on('error', () => {});
    return owned;
  }

  function stopOwned() {
    clearTimeout(idleTimer);
    if (!child || child.stopping) return;
    child.stopping = true;
    remote = null;
    // Windows venv 启动器下还有真正持有模型的 Python，服务通过 stdin EOF 自行退出。
    child.process.stdin.end();
  }

  function checkRequest(signal) {
    signal.throwIfAborted();
    if (!enabled()) throw new Error('CosyVoice3 未启用');
  }

  async function waitForService(signal) {
    while (child?.stopping) await sleep(START_POLL_MS, undefined, { signal });
    checkRequest(signal);
    const existing = await readHealth(signal);
    checkRequest(signal);
    rememberHealth(existing);
    if (existing.status) return existing.status;
    if (!launch || (existing.error?.cause?.code ?? existing.error?.code) !== 'ECONNREFUSED') {
      throw new Error(reason);
    }

    const owned = child || startOwned();
    try {
      while (child === owned) {
        await sleep(START_POLL_MS, undefined, { signal });
        checkRequest(signal);
        const health = await readHealth(signal);
        checkRequest(signal);
        if (health.status) {
          rememberHealth(health);
          return health.status;
        }
      }
      throw new Error(owned.error || '本机 CosyVoice3 启动失败');
    } catch (error) {
      if (child === owned) stopOwned();
      throw error;
    }
  }

  function speak(text, options = {}) {
    if (!available()) return Promise.resolve({ ok: false, error: reason || 'CosyVoice3 未启用' });
    const input = typeof text === 'string' ? text.trim() : '';
    if (!input || input.length > 300) return Promise.resolve({ ok: false, error: '语音正文须为 1–300 字' });
    const config = getConfig();
    const spoken = normalizeTtsText(input, { punctuate: config.punctuate !== false, insertComma: false }) || input;
    const delivery = resolveCosyVoiceDelivery(config, options);
    const timeout = Math.max(5000, Math.min(180000, Number(config.timeoutMs) || 180000));
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(timeout)]);

    clearTimeout(idleTimer);
    pending++;
    const run = queue.then(async () => {
      const status = await waitForService(signal);
      const key = createHash('sha1')
        .update(JSON.stringify(['cosyvoice3', apiUrl, status.model, status.voice, status.audioRevision ?? 1, spoken, delivery]))
        .digest('hex').slice(0, 16);
      const file = path.join(outDir, 'tts-' + key + '.wav');
      const existing = wavDurationSec(file);
      if (existing > 0) return { ok: true, file, durSec: existing, cached: true, speed: delivery.speed };

      const start = Date.now();
      const response = await fetchImpl(apiUrl + '/api/tts/v1/speak', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: spoken, ...delivery }),
        redirect: 'error',
        signal
      });
      if (!response.ok) throw new Error('CosyVoice3 合成接口 HTTP ' + response.status);
      if (!/^audio\/(?:x-)?wav(?:;|$)/i.test(response.headers.get('content-type') || '')) {
        throw new Error('CosyVoice3 返回的内容不是 WAV');
      }
      const data = Buffer.from(await response.arrayBuffer());
      checkRequest(signal);
      fs.mkdirSync(outDir, { recursive: true });
      const tmp = file + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(tmp, data, { flag: 'wx' });
        const durSec = wavDurationSec(tmp);
        if (!durSec) throw new Error('CosyVoice3 返回了无效 WAV');
        fs.renameSync(tmp, file);
        return { ok: true, file, durSec, synthSec: (Date.now() - start) / 1000, cached: false, speed: delivery.speed };
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }).catch((error) => {
      const failure = signal.aborted ? signal.reason : error;
      return {
        ok: false,
        error: failure.name === 'TimeoutError' ? 'CosyVoice3 等待或合成超时' : failure.cause?.code || failure.message
      };
    }).finally(() => {
      pending--;
      if (!pending && child && !child.stopping) idleTimer = setTimeout(stopOwned, idleMs).unref();
    });
    queue = run;
    return run;
  }

  const probe = () => ({ apiUrl, voiceName: remote?.voice || '达妮娅', reason: available() ? '' : reason, ok: available() });
  return {
    available,
    probe,
    refreshHealth,
    speak,
    status: () => ({
      enabled: getConfig().enabled === true,
      available: available(),
      state: !available() ? 'unavailable' : remote ? 'ready' : child && !child.stopping ? 'starting' : 'idle',
      provider: 'cosyvoice3',
      apiUrl,
      voice: remote?.voice || '达妮娅',
      version: remote?.model || 'CosyVoice3',
      device: remote?.device || '',
      error: available() ? null : reason || null
    }),
    pruneCache: (options) => pruneTtsCache(outDir, options),
    shutdown() {
      lifecycle.abort();
      stopOwned();
    }
  };
}
