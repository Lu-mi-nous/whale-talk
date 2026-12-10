import fs from 'node:fs';
import { mkdtemp, rm, rmdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { findFfmpeg } from '../../../src/plugin-api/process.js';
import { fetchMusicAudio } from './bili.js';
import { BiliMusicError, cleanMusicLabel } from './music-sources.js';

const exec = promisify(execFile);
const MIB = 1024 * 1024;
const LIMITS = { voice: 25 * MIB, file: 100 * MIB, source: 100 * MIB };
// B 站取歌原链路抽样平均 -16.7 LUFS。将目标提高 3 dB，并给 AAC 编码留出峰值余量。
const MUSIC_LOUDNESS = 'loudnorm=I=-13.7:TP=-2.5:LRA=50';
const MEASURED_FIELDS = {
  input_i: 'measured_I', input_tp: 'measured_TP', input_lra: 'measured_LRA',
  input_thresh: 'measured_thresh', target_offset: 'offset'
};

async function runFfmpeg(bin, args, options) {
  const result = exec(bin, args, options);
  const closed = new Promise((resolve) => result.child.once('close', resolve));
  try {
    return await result;
  } finally {
    // 中止时 execFile 可能先拒绝。等进程关闭文件后再清理 Windows 上的临时音轨。
    await closed;
  }
}

function audioCdnUrl(raw) {
  const url = new URL(raw);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port
      || !/(^|\.)bilivideo\.(com|cn|net)$/.test(url.hostname)) {
    throw new Error('非 B 站音频 CDN');
  }
  url.protocol = 'https:';
  return url;
}

async function downloadAudio(url, file, limit, { fetchImpl, signal }) {
  const response = await fetchImpl(audioCdnUrl(url), {
    redirect: 'manual',
    headers: { referer: 'https://www.bilibili.com/' },
    signal
  });
  const declared = Number(response.headers.get('content-length'));
  if (response.status !== 200 || !response.body || declared > limit) {
    await response.body?.cancel();
    if (declared > limit) throw new BiliMusicError('这首歌的音频超出了发送大小上限。');
    throw new Error('音频 CDN 没有返回完整音轨');
  }
  let bytes = 0;
  const sizeGate = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > limit) return callback(new BiliMusicError('这首歌的音频超出了发送大小上限。'));
      callback(null, chunk);
    }
  });
  await pipeline(Readable.fromWeb(response.body), sizeGate, fs.createWriteStream(file), { signal });
  if (!bytes || (declared && declared !== bytes)) throw new Error('音轨下载不完整');
}

async function normalizeAudio(source, output, { durationSec, ffmpeg, limit, signal }) {
  const input = [
    '-hide_banner', '-nostats', '-nostdin', '-y', '-xerror',
    '-protocol_whitelist', 'file,pipe', '-f', 'mov', '-i', source, '-map', '0:a:0'
  ];
  const options = { windowsHide: true, signal, maxBuffer: 64 * 1024 };
  const { stderr } = await runFfmpeg(ffmpeg, [...input, '-af', `${MUSIC_LOUDNESS}:print_format=json`, '-f', 'null', '-'], options);
  const measurements = stderr.match(/\{\s*"input_i"[^{}]*\}/g);
  const report = JSON.parse(measurements?.at(-1) ?? '{}');
  let encoding = ['-c:a', 'copy'];
  // 静音或整段低于测量门限时，保持原音轨，避免把底噪放大。
  if (report.input_i !== '-inf') {
    const measured = Object.entries(MEASURED_FIELDS).map(([field, option]) => {
      const value = Number(report[field]);
      if (!Number.isFinite(value)) throw new Error('FFmpeg 未返回完整的响度测量');
      return `${option}=${value}`;
    });
    const filter = [MUSIC_LOUDNESS, ...measured, 'linear=true'].join(':');
    // 长文件按时长降低码率，给容器开销留空间。
    const bitrate = Math.min(192_000, Math.floor(limit * 0.95 * 8 / Math.max(1, durationSec || 1)));
    encoding = ['-af', filter, '-c:a', 'aac', '-b:a', String(bitrate), '-ar', '48000'];
  }
  await runFfmpeg(ffmpeg, [
    ...input, '-loglevel', 'error', '-map_metadata', '-1', '-map_chapters', '-1',
    ...encoding, '-movflags', '+faststart', output
  ], options);
}

async function prepareAudio(urls, source, output, { mode, durationSec, ffmpeg, fetchImpl, signal }) {
  const limit = LIMITS[mode];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(mode === 'voice' ? 120_000 : 300_000)]);
  let problem;
  for (const url of urls.slice(0, 3)) {
    if (deadline.aborted) break;
    try {
      await downloadAudio(url, source, limit, { fetchImpl, signal: AbortSignal.any([deadline, AbortSignal.timeout(25000)]) });
      if (mode !== 'source') await normalizeAudio(source, output, { durationSec, ffmpeg, limit, signal: deadline });
      const { size } = await stat(mode === 'source' ? source : output);
      if (size > limit) throw new BiliMusicError('这首歌的音频超出了发送大小上限。');
      if (size > 0) return;
    } catch (error) {
      if (error instanceof BiliMusicError) problem = error;
    }
  }
  throw problem ?? new BiliMusicError('这条音轨暂时取不到，可以稍后再试。');
}

export async function withMusicAudio(track, mode, send, {
  signal = new AbortController().signal, fetchImpl = globalThis.fetch,
  resolveAudio = fetchMusicAudio, ffmpeg = findFfmpeg()
} = {}) {
  if (mode === 'voice' && track.durationSec > 15 * 60) throw new BiliMusicError('这首歌超过 15 分钟，请选择下载文件。');
  if (mode !== 'source' && !ffmpeg) throw new BiliMusicError('服务器还没有配置 FFmpeg，暂时无法取歌。');
  const urls = await resolveAudio(track.bvid, track.cid, { signal }).catch(() => []);
  if (!urls.length) throw new BiliMusicError('这个分 P 暂时没有可用的音轨。');
  signal.throwIfAborted();

  const dir = await mkdtemp(path.join(os.tmpdir(), 'bili-music-'));
  const source = path.join(dir, 'track.mp4');
  const output = path.join(dir, 'track.m4a');
  try {
    await prepareAudio(urls, source, output, { mode, durationSec: track.durationSec, ffmpeg, fetchImpl, signal });
    const title = cleanMusicLabel(track.title, 76).replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '');
    const name = `${title || 'B站音频'}-${track.bvid}${track.page > 1 ? '-P' + track.page : ''}.m4a`;
    return await send({ path: mode === 'source' ? source : output, name, mode, title: track.title });
  } finally {
    await Promise.allSettled([rm(source, { force: true }), rm(output, { force: true })]);
    await rmdir(dir).catch(() => {});
  }
}
