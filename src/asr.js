// 本地语音转写（ASR）：把音轨变成文字，让模型"听见"。
//
// 需求（2026-10-21 用户）：「设计新的可以让模型同时接收视觉和听觉信息的方案」。
//
// ── 先说清楚为什么只能走"转文字"这条路（全部实测，不是推测）──
//
//   1. 网关的内容类型白名单：实测 9 种 type，**只接受 `text` 与 `image_url`**。
//      `input_audio` / `audio` / `file` / `image`（DSH 原生写法）全部在解析层
//      被拒：`code 11101 Parse message failed: unsupported content type`。
//      `video_url` 能通过解析，但模型侧会拒绝（见 2）。
//   2. 视频输入也不可用：`global:deepseek-v4.1-flash` 明确回答
//      「无法查看该视频，请切换支持视频的多模态模型或上传截图」；
//      `gemini-3.5-flash` 返回空壳；`gpt-5.6-sol`/`gpt-5.5`/`glm-5.1` 直接报错；
//      `glm-5v-turbo`/`glm-5.3` 明确说「不具备处理视频文件的能力」。
//   3. DSH 的 prompt 协议（`promptContentPartSchema`）只有 text / image 两种。
//
// 结论：**"听觉"必须以文字形态进入模型**。所以这条路是唯一可行的，
// 而不是"退而求其次"——音轨转写成文字后，模型确实"听到"了内容。
//
// ── 模型进程生命周期 ──────────────────────────────────────────────────
//
// 实测 large-v3（3.1GB，int8/CPU）：**加载 7 秒**，而识别本身
// 12 秒音频约 10.7 秒、22 秒音频约 12.3 秒——**耗时几乎与时长无关**（固定开销为主）。
// 首次识别启动 Python 子进程。之后用 stdin/stdout 逐行传 JSON，连续识别共用模型，
// 最后一次任务完成后空闲 5 分钟退出。
//
// ── 模型来源 ───────────────────────────────────────────────────────────
//
// 优先复用本机已存在的 faster-whisper 模型目录（用户 2026-10-21 指定：
// `E:\Program Files\FasterWhisperGUI\models\faster-whisper-large-v3`），
// 避免重复下载 3GB。找不到时按配置的模型名让 faster-whisper 自己下载。
//
// 实测质量（同一段音频）：
//   large-v3 → 「今天天气不错，我们一起去公园散步吧。记得带上那把红色的雨伞。」（完全正确）
//   base     → 「今天天氣不錯…記得戴上納法紅色的魚閃。」（后半句错）
// 所以默认 large-v3；要更快可以配 small/base，但中文质量会明显下降。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const IDLE_MS = 5 * 60_000;

/** 本机已知的 faster-whisper 模型目录（用户指定，优先复用，免下载 3GB）。 */
export const KNOWN_MODEL_DIRS = [
  'E:\\Program Files\\FasterWhisperGUI\\models\\faster-whisper-large-v3',
  'E:\\Program Files\\FasterWhisperGUI\\models\\faster-whisper-large-v2',
  'E:\\Program Files\\FasterWhisperGUI\\models\\faster-whisper-medium',
  'E:\\Program Files\\FasterWhisperGUI\\models\\faster-whisper-small'
];

/** 判断参数是"本地模型目录"（含 model.bin）还是 huggingface 的模型名。 */
export function resolveModelSpec(spec) {
  const s = String(spec ?? '').trim();
  if (!s) return null;
  // 绝对路径 / 含分隔符：当目录处理
  if (/[\\/]/.test(s) || /^[A-Za-z]:/.test(s)) {
    try {
      if (fs.existsSync(path.join(s, 'model.bin'))) return { kind: 'dir', value: s };
    } catch { /* 不存在就往下走 */ }
    return { kind: 'missing-dir', value: s };
  }
  return { kind: 'name', value: s };
}

/** 自动挑一个可用模型：配置优先 → 已知目录 → 名字兜底。 */
export function pickModelSpec(configured) {
  const explicit = resolveModelSpec(configured);
  if (explicit && explicit.kind !== 'missing-dir') return explicit;
  for (const d of KNOWN_MODEL_DIRS) {
    const r = resolveModelSpec(d);
    if (r && r.kind === 'dir') return r;
  }
  // 都没有：让 faster-whisper 按名字下载（需要网络与 HF 访问）
  return { kind: 'name', value: String(configured || 'base').trim() || 'base' };
}

/**
 * 按需启动的 ASR 引擎。
 *
 * 状态机：
 *   idle     —— 还没启动（下次识别时启动）
 *   starting —— 正在加载模型（约 7 秒；期间来的请求排队）
 *   ready    —— 可用
 *   failed   —— 启动失败（记录原因，按退避时间重试，不阻塞其它功能）
 */
export function createAsrEngine(opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const pythonBin = String(opts.python || 'python');
  const cpuThreads = Math.max(1, Math.min(32, Number(opts.cpuThreads) || 8));
  const modelSpec = pickModelSpec(opts.model);
  const model = modelSpec.kind === 'dir' ? path.basename(modelSpec.value) : modelSpec.value;
  const scriptPath = path.join(ROOT, 'scripts', 'asr-server.py');
  // 单次识别超时：实测 22 秒音频约 12 秒；留足余量给长音频与慢机器
  const timeoutMs = Math.max(10000, Number(opts.timeoutMs) || 120000);
  const startupTimeoutMs = Math.max(60000, timeoutMs);
  // 启动失败后的重试退避（避免每次刷视频都白等一次 7 秒加载）
  const retryAfterMs = Math.max(60000, Number(opts.retryAfterMs) || 10 * 60 * 1000);
  const idleMs = opts.idleMs ?? IDLE_MS;

  let child = null;
  let state = 'idle';        // idle | starting | ready | failed
  let lastError = '';
  let failedAt = 0;
  let queue = Promise.resolve();
  let closing = Promise.resolve();
  let generation = 0;
  let pending = 0;
  let idleTimer = null;
  let loadSec = null;

  const isEnabled = () => opts.enabled !== false;
  const inBackoff = () => state === 'failed' && Date.now() - failedAt < retryAfterMs;

  function stopWorker(force = false) {
    clearTimeout(idleTimer);
    const proc = child;
    if (!proc) return;
    child = null;
    state = 'idle';
    loadSec = null;
    // 等旧进程退出再接下一条，避免两个模型并存。
    closing = new Promise((resolve) => {
      const timer = setTimeout(() => proc.kill('SIGKILL'), 3000).unref();
      proc.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    proc.stdin.end('__quit__\n');
    if (force) proc.kill('SIGKILL');
  }

  function spawnServer() {
    return new Promise((resolve, reject) => {
      let proc;
      try {
        proc = spawn(pythonBin, [scriptPath, modelSpec.value, String(cpuThreads)], {
          cwd: ROOT,
          windowsHide: true,
          // 中文 Windows 的 Python 管道可能默认用 GBK，ASR 行协议固定用 UTF-8。
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        reject(new Error(`无法启动 ASR 进程：${error?.message ?? error}`));
        return;
      }
      child = proc;
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdin.on('error', () => {}); // 写入失败由当前任务处理，退出时可能收到 EPIPE。
      let settled = false;
      let stderrBuf = '';
      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (child === proc) stopWorker(true);
        reject(new Error(`ASR 模型加载超时（>${Math.round(startupTimeoutMs / 1000)}s）`));
      }, startupTimeoutMs);

      // 启动脚本在 stderr 写 READY，确认模型已加载。
      const onData = (chunk) => {
        stderrBuf = (stderrBuf + chunk).slice(-4000);
        const m = /READY\s*(\{[^\n]*\})/.exec(stderrBuf);
        if (m && !settled) {
          settled = true;
          clearTimeout(readyTimer);
          let info = {};
          try { info = JSON.parse(m[1]); } catch {}
          proc.stderr.removeListener('data', onData);
          proc.stderr.resume();
          resolve({ proc, info });
        }
      };
      proc.stderr.on('data', onData);
      proc.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (child === proc) child = null;
        reject(new Error(`ASR 进程启动失败：${e?.message ?? e}`));
      });
      proc.on('exit', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new Error(`ASR 进程提前退出（code=${code}）：${stderrBuf.slice(-200)}`));
        }
        // 运行期退出：标记不可用，下次识别时重建
        if (child === proc) {
          child = null;
          if (state === 'ready') {
            state = 'failed';
            loadSec = null;
            lastError = `ASR 进程退出（code=${code}）`;
            failedAt = Date.now();
            log(`[ASR] 进程退出（code=${code}），下次识别时会重新拉起`);
          }
        }
      });
    });
  }

  async function ensureReady(requestGeneration) {
    if (!isEnabled()) throw new Error('ASR 未启用');
    await closing;
    if (requestGeneration !== generation) throw new Error('ASR 已关闭');
    if (state === 'ready' && child) return child;
    if (inBackoff()) {
      throw new Error(`ASR 暂不可用（${lastError}），${Math.round((retryAfterMs - (Date.now() - failedAt)) / 60000)} 分钟后重试`);
    }
    state = 'starting';
    try {
      const { proc, info } = await spawnServer();
      if (requestGeneration !== generation) throw new Error('ASR 已关闭');
      if (child !== proc) throw new Error('ASR 进程在就绪时退出');
      state = 'ready';
      lastError = '';
      loadSec = Number(info?.loadSec) || 0;
      log(`[ASR] 已就绪（${model}，加载 ${loadSec}s，${cpuThreads} 线程）`);
      return proc;
    } catch (error) {
      if (requestGeneration === generation) {
        state = 'failed';
        failedAt = Date.now();
        lastError = String(error?.message ?? error);
        log(`[ASR] 启动失败：${lastError}`);
      }
      throw error;
    }
  }

  /** 真正的一次识别（单飞：串行化，避免并发把 CPU 打满）。 */
  function transcribeOnce(proc, audioPath) {
    return new Promise((resolve, reject) => {
      let buf = '';
      let settled = false;
      const finish = (error, value) => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        proc.stdout.off('data', onData);
        proc.off('exit', onExit);
        if (error) reject(error);
        else resolve(value);
        return true;
      };
      const onExit = (code) => finish(new Error(`ASR 进程在识别时退出（code=${code}）`));
      const failTransport = (error) => {
        // 管道没有请求 ID。超时后废弃旧进程，避免把迟到的结果交给下一条请求。
        if (finish(error) && child === proc) stopWorker(true);
      };
      const timer = setTimeout(() => {
        failTransport(new Error(`ASR 识别超时（>${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);

      const onData = (chunk) => {
        buf += chunk;
        let idx;
        // 逐行解析：一行一个 JSON 结果
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let j;
          try { j = JSON.parse(line); } catch { continue; }
          if (j?.error) finish(new Error(`ASR 失败：${j.error}`));
          else finish(null, { text: String(j?.text ?? '').trim(), lang: String(j?.lang ?? ''), asrSec: Number(j?.asrSec) || 0 });
          return;
        }
      };
      proc.stdout.on('data', onData);
      proc.once('exit', onExit);
      const writeFailed = (error) => failTransport(new Error(`写入 ASR 进程失败：${error?.message ?? error}`));
      try {
        proc.stdin.write(`${audioPath}\n`, (error) => {
          if (error) writeFailed(error);
        });
      } catch (error) {
        writeFailed(error);
      }
    });
  }

  function enqueue(operation) {
    const requestGeneration = generation;
    clearTimeout(idleTimer);
    pending++;
    const run = queue.then(async () => {
      const proc = await ensureReady(requestGeneration);
      if (requestGeneration !== generation) throw new Error('ASR 已关闭');
      return operation?.(proc);
    }).finally(() => {
      pending--;
      if (pending === 0 && state === 'ready' && child) {
        idleTimer = setTimeout(stopWorker, idleMs).unref();
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  return {
    /** 当前状态（给控制台展示；不含任何路径以外的敏感信息）。 */
    status() {
      return {
        enabled: isEnabled(),
        state,
        model,
        modelPath: modelSpec.kind === 'dir' ? modelSpec.value : '',
        modelKind: modelSpec.kind,
        cpuThreads,
        loaded: state === 'ready',
        loadSec,
        error: lastError || null,
        // 失败后还要等多久才会重试
        retryInMs: state === 'failed' ? Math.max(0, retryAfterMs - (Date.now() - failedAt)) : 0
      };
    },

    /** 是否可以接收请求。idle 时由第一次识别加载模型。 */
    available() {
      return isEnabled() && !inBackoff();
    },

    /**
     * 转写一个音频文件。
     *
     * @param {string} audioPath 本地音频路径（wav/mp3/m4a 都行，ffmpeg 解码）
     * @returns {Promise<{text:string, lang:string, asrSec:number}>}
     */
    async transcribe(audioPath) {
      if (!isEnabled()) throw new Error('ASR 未启用');
      if (!audioPath || !fs.existsSync(audioPath)) throw new Error('音频文件不存在');
      return enqueue((proc) => transcribeOnce(proc, audioPath));
    },

    /** 显式预热。与转写共用队列和空闲回收。 */
    async warmup() {
      try { await enqueue(); return true; } catch { return false; }
    },

    /** 关闭（进程退出时清理）。 */
    shutdown() {
      generation++;
      stopWorker(true);
      state = 'idle';
      lastError = '';
      return closing;
    }
  };
}
