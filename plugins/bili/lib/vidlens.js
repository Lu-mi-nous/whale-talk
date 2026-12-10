import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { findFfmpeg } from '../../../src/plugin-api/process.js';
import { captureVidLensClip } from './bili.js';

const TOOL_LIMIT_MS = 100000;
const MAX_SHEET_BYTES = 4 * 1024 * 1024;

export function createVidLensAnalyzer(root) {
  const runtime = path.join(root, 'state', 'vidlens');
  const python = process.platform === 'win32'
    ? path.join(runtime, 'venv', 'Scripts', 'python.exe')
    : path.join(runtime, 'venv', 'bin', 'python');
  const script = path.join(runtime, 'dsh-vidlens', 'bridge', 'vidlens_bridge.py');

  return async function analyze(info, opts = {}) {
    if (!existsSync(script) || !existsSync(python)) throw new Error('VidLens 后端未安装');
    if (!/^BV[0-9A-Za-z]{10}$/.test(info?.bvid ?? '')) throw new Error('VidLens 需要已解析的 BV 号');
    const work = await mkdtemp(path.join(runtime, 'watch-'));
    try {
      const model = !opts.subtitleText && opts.asrEnabled !== false ? opts.asr?.status?.().modelPath : '';
      const ffmpeg = findFfmpeg();
      if (!ffmpeg) throw new Error('VidLens 需要 FFmpeg');
      const timeoutMs = Math.min(TOOL_LIMIT_MS, Math.max(1000, Number(opts.vidlensTimeoutMs) || TOOL_LIMIT_MS));
      const deadline = Date.now() + timeoutMs;
      const file = path.join(work, 'clip.mp4');
      const from = Math.max(0, Number(opts.skipSeconds) || 0);
      const seconds = Math.min(opts.seconds, (Number(info.durationSec) || Infinity) - from);
      if (!(seconds > 0) || seconds > 240) throw new Error('观看时间窗超出 VidLens 范围');
      await captureVidLensClip(info, file, { from, seconds, ffmpeg, timeoutMs: Math.min(35000, timeoutMs) });
      if (Date.now() >= deadline) throw new Error('VidLens 分析超时');
      const calls = makeRequests(file, seconds, opts, model);
      const replies = await callBridge(python, script, calls, {
        cwd: runtime,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          VIDLENS_OUT: work,
          VIDLENS_INLINE_IMAGES: 'always',
          VIDLENS_TAGGING_DIR: path.join(runtime, 'audio-tagging', 'ced-mini'),
          VIDLENS_MODEL_AUTO_DOWNLOAD: 'off',
          VIDLENS_COOKIES: '',
          VIDLENS_COOKIES_FROM_BROWSER: '',
          // Upstream 1.8.0 retitles text using a regexp, which throws on sheet's list of image blocks.
          VIDLENS_TOOL_PREFIX: 'video_',
          ...(ffmpeg ? { IMAGEIO_FFMPEG_EXE: ffmpeg } : {})
        },
        timeoutMs: Math.max(1, deadline - Date.now())
      });
      const grid = await collectGrid(work, calls, replies);
      return { ...grid, skipSeconds: from };
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  };
}

function makeRequests(file, seconds, opts, model) {
  const pageSize = Math.min(30, Math.max(4, Math.floor(Number(opts.tilesPerSheet) || 30)));
  const frames = Math.max(1, Math.min(120, Math.ceil(opts.frames)));
  const pages = Math.ceil(frames / pageSize);
  const sheets = Array.from({ length: pages }, (_, i) => {
    const firstFrame = Math.floor(frames * i / pages);
    const nextFrame = Math.floor(frames * (i + 1) / pages);
    const start = seconds * firstFrame / frames;
    const stop = seconds * nextFrame / frames;
    const count = nextFrame - firstFrame;
    const cols = Math.min(6, Math.ceil(Math.sqrt(count)));
    return { tool: 'sheet', args: { url: file, start, end: stop, cols, rows: Math.ceil(count / cols) } };
  });
  const audio = { tool: 'soundscape', args: { url: file, start: 0, end: seconds, top_k: 5 } };
  const window = { tool: 'window', args: { url: file, start: 0, end: seconds, model } };
  return [...sheets, audio, ...(model ? [window] : [])];
}

function callBridge(python, script, calls, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-u', script], {
      cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    });
    const reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const results = [];
    let requested = false;
    let failure;
    const timeout = setTimeout(() => stop(new Error('VidLens 分析超时')), timeoutMs);
    function stop(error) {
      if (failure) return;
      failure = error;
      if (process.platform === 'win32' && child.pid) {
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 }, () => child.kill());
      } else {
        child.kill('SIGKILL');
      }
    }
    child.on('error', () => stop(new Error('VidLens 工作进程无法启动')));
    child.stdin.on('error', () => stop(new Error('VidLens 工作进程无法接收请求')));
    child.on('close', () => {
      clearTimeout(timeout);
      reader.close();
      if (failure) reject(failure);
      else if (results.length !== calls.length) reject(new Error('VidLens 未返回完整分析结果'));
      else resolve(results);
    });
    function sendNext() {
      const call = calls[results.length];
      if (!call) { child.stdin.end(); return; }
      child.stdin.write(JSON.stringify({ id: results.length + 1, ...call }) + '\n');
    }
    reader.on('line', (line) => {
      if (failure || !line.trim()) return;
      let reply;
      try { reply = JSON.parse(line); }
      catch { stop(new Error('VidLens 返回格式错误')); return; }
      if (reply?.op === 'ready' && reply.ok && !requested) {
        requested = true;
        sendNext();
        return;
      }
      if (!requested || !reply?.ok || reply.id !== results.length + 1) {
        stop(new Error('VidLens 工作进程调用失败'));
        return;
      }
      const tool = calls[results.length].tool;
      if (typeof reply.text !== 'string') { stop(new Error('VidLens 返回格式错误')); return; }
      if (/^ERROR(?:\[[A-Z_]+\])?:/i.test(reply.text ?? '')
        || (tool === 'sheet' && !reply.images?.length)
        || (tool === 'soundscape' && !reply.text?.startsWith('# 声音景观'))
        || (tool === 'window' && !reply.text?.startsWith('# '))) {
        stop(new Error('VidLens 未能完成' + { sheet: '画面提取', soundscape: '声音分析', window: '台词转写' }[tool]));
        return;
      }
      results.push(reply);
      sendNext();
    });
  });
}

async function collectGrid(work, calls, replies) {
  const sheets = [];
  let frames = 0;
  let soundText = '';
  let asrText = '';
  const cacheRoot = await realpath(work);
  const timing = /\b(\d+:\d{2}(?::\d{2})?\.\d{3})\s*→\s*(\d+:\d{2}(?::\d{2})?\.\d{3})/;
  let end = calls[0].args.start;
  const { cols, rows } = calls[0].args;
  for (const [i, { tool, args }] of calls.entries()) {
    const reply = replies[i];
    if (tool === 'sheet') {
      for (const image of reply.images) {
        const file = await realpath(image.path);
        const relative = path.relative(cacheRoot, file);
        const size = await stat(file);
        if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
          || !size.isFile() || size.size > MAX_SHEET_BYTES || !size.size) {
          throw new Error('VidLens 返回了无效拼图');
        }
        const buffer = await readFile(file);
        if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) throw new Error('VidLens 拼图格式无效');
        sheets.push({ buffer, mimeType: 'image/jpeg', frames: args.cols * args.rows });
      }
      frames += args.cols * args.rows;
      const measuredEnd = reply.text?.match(timing)?.[2];
      end = measuredEnd ? measuredEnd.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0) : args.end;
    } else if (tool === 'soundscape') {
      soundText = reply.text.split('\n').filter((line) => /^- \x60/.test(line)).slice(0, 12).join('\n').slice(0, 1200);
    } else {
      asrText = reply.text.split('\n')
        .filter((line) => /^- \x60/.test(line) && !/以下是普通话的发言|请用简体中文转写[。.]?$/.test(line))
        .join('\n').slice(0, 1200);
    }
  }
  return {
    ...sheets[0], sheets, cols, rows, frames, soundText, asrText,
    seconds: Math.round((end - calls[0].args.start) * 1000) / 1000,
    analyzer: 'vidlens'
  };
}
