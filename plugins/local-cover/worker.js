import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findFfmpeg } from '../../src/plugin-api/process.js';

const SEED_DIR = 'seed-vc-51383efd921027683c89e5348211d93ff12ac2a8';
const CHECKPOINTS = [
  ['models--Plachta--Seed-VC', 'DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth', 820865494],
  ['models--Plachta--Seed-VC', 'config_dit_mel_seed_uvit_whisper_base_f0_44k.yml'],
  ['models--lj1995--VoiceConversionWebUI', 'rmvpe.pt', 181184272],
  ['models--funasr--campplus', 'campplus_cn_common.bin', 28036335],
  ['hf_cache/models--nvidia--bigvgan_v2_44khz_128band_512x', 'bigvgan_generator.pt', 489041291],
  ['hf_cache/models--openai--whisper-small', 'model.safetensors', 966995080]
];

function filePresent(file, expectedSize) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && (expectedSize == null ? stat.size > 0 : stat.size === expectedSize);
  } catch { return false; }
}

function hasCheckpoints(runtimeDir) {
  return CHECKPOINTS.every(([name, file, size]) => {
    const repo = path.join(runtimeDir, 'checkpoints', name);
    try {
      const rev = fs.readFileSync(path.join(repo, 'refs', 'main'), 'utf8').trim();
      return /^[0-9a-f]{40,64}$/i.test(rev) && filePresent(path.join(repo, 'snapshots', rev, file), size);
    } catch { return false; }
  });
}

const bounded = (value, fallback, min, max) => Number.isInteger(value) && value >= min && value <= max ? value : fallback;

export function probeCoverRuntime(root, config, ffmpeg = findFfmpeg()) {
  const runtimeDir = path.resolve(root, config.runtimeDir || '../AstrBot/data/cover_runtime');
  const python = path.join(runtimeDir, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const bundledReference = path.resolve(root, 'CosyVoice3/assets/dania-neutral.wav');
  const reference = config.referenceAudio ? path.resolve(root, config.referenceAudio) : bundledReference;
  if (!ffmpeg) return { ok: false, error: '本地翻唱需要 FFmpeg。' };
  if (!filePresent(python)) return { ok: false, error: '找不到翻唱的 Python 环境，请检查控制台的翻唱运行目录。' };
  if (!filePresent(path.join(runtimeDir, SEED_DIR, 'inference.py')) || !hasCheckpoints(runtimeDir)
      || !filePresent(path.join(runtimeDir, 'cache/torch/hub/checkpoints/955717e8-8726e21a.th'), 84141911)) {
    return { ok: false, error: '翻唱运行目录缺少完整的 Demucs 或 Seed-VC 模型。' };
  }
  if (path.extname(reference).toLowerCase() !== '.wav' || !filePresent(reference)) {
    return { ok: false, error: '找不到参考音色 WAV，请检查控制台的参考音频路径。' };
  }
  return {
    ok: true, runtimeDir, python, reference, ffmpeg,
    device: ['cuda', 'cpu'].includes(config.device) ? config.device : 'auto',
    seconds: bounded(config.seconds, 24, 5, 120),
    steps: bounded(config.steps, 30, 10, 50),
    backing: bounded(config.backing, 90, 0, 100)
  };
}

function runWorker(python, args, { runtimeDir, ffmpeg, signal }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32';
    const child = spawn(python, args, {
      cwd: runtimeDir, windowsHide: true, detached: !windows, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, QQB_COVER_FFMPEG: ffmpeg }
    });
    let error;
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.once('error', (failure) => { error = failure; });
    const abort = () => {
      if (!child.pid || child.exitCode != null || child.signalCode != null) return;
      if (windows) {
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (failure) => {
          if (failure) child.kill();
        });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (error || code !== 0) reject(error ?? new Error(`翻唱进程退出 ${code}：${stderr.trim().split(/\r?\n/).at(-1)}`));
      else resolve();
    });
  });
}

export function createCoverRenderer({ script, run = runWorker }) {
  return async function render(source, runtime, request, send, signal) {
    const temp = await realpath(os.tmpdir());
    const dir = await mkdtemp(path.join(temp, 'qqb-cover-'));
    const filename = path.join(dir, 'cover.wav');
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(900_000)]);
      await run(runtime.python, [
        '-B', '-X', 'utf8', '-u', script, source, runtime.reference, filename,
        '--start', String(request.startSeconds), '--seconds', String(request.seconds === -1 ? 900 : request.seconds),
        '--device', runtime.device, '--steps', String(runtime.steps), '--backing', String(runtime.backing)
      ], { runtimeDir: runtime.runtimeDir, ffmpeg: runtime.ffmpeg, signal: deadline });
      deadline.throwIfAborted();
      const fd = await open(filename, 'r');
      try {
        const header = Buffer.alloc(12);
        await fd.read(header);
        if ((await fd.stat()).size <= 44 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8) !== 'WAVE') {
          throw new Error('翻唱进程没有生成可用的 WAV');
        }
      } finally { await fd.close(); }
      deadline.throwIfAborted();
      return await send(filename);
    } finally {
      const checked = await realpath(dir).catch(() => null);
      if (checked && path.dirname(checked) === temp && path.basename(checked).startsWith('qqb-cover-')) {
        await rm(checked, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
}
