import fs from 'node:fs';
import { createJsonStore } from '../state/store.js';

export const DECISION_SAMPLE_HOURS = 24;
const DAY_MS = DECISION_SAMPLE_HOURS * 3_600_000;
const MAX_LEGACY_BYTES = 1024 * 1024;

function withinDay(sample, at) {
  return Number.isFinite(sample?.at) && sample.at >= at - DAY_MS && sample.at <= at;
}

function readLegacySamples(file, now) {
  if (!file) return [];
  try {
    const { size, mtimeMs } = fs.statSync(file);
    if (!size || mtimeMs < now - DAY_MS) return [];
    const length = Math.min(size, MAX_LEGACY_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    let text;
    try {
      const read = fs.readSync(fd, buffer, 0, length, size - length);
      text = buffer.subarray(0, read).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }

    // 旧桥接日志只有 UTC 时分秒。从末尾的文件时间往回推算跨过的 UTC 零点。
    let laterAt = Math.min(mtimeMs, now);
    let dayStart = Math.floor(laterAt / DAY_MS) * DAY_MS;
    const samples = [];
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= (size > length ? 1 : 0); i--) {
      const header = /^(\d\d):(\d\d):(\d\d) \[bridge\] (.+)$/.exec(lines[i]);
      if (!header) continue;
      const [, hour, minute, second, message] = header;
      let at = dayStart + (Number(hour) * 3600 + Number(minute) * 60 + Number(second)) * 1000;
      if (at - laterAt > DAY_MS / 2) {
        dayStart -= DAY_MS;
        at -= DAY_MS;
      }
      laterAt = at;
      if (at < now - DAY_MS || at > now) continue;
      const decision = /^\[decisionGate\] (放行唤醒|跳过唤醒) ((?:group|private):\d+)（([^）]+)）：noul=([\d.]+) (?:>=|<) ([\d.]+)/.exec(message);
      if (decision) {
        const [, result, key, reason, score, cutoff] = decision;
        const noul = Number(score);
        const threshold = Number(cutoff);
        if (Number.isFinite(noul) && noul >= 0 && noul <= 1 && Number.isFinite(threshold)) {
          samples.push({ at, key, reason: reason.split(':')[0], noul, threshold, allow: result === '放行唤醒' });
        }
        continue;
      }
      const failure = /^\[decisionGate\] (?:调用失败，已|响应格式无效，已) (fail-open 放行|fail-close 拦截) ((?:group|private):\d+)（([^）]+)）/.exec(message);
      if (failure) {
        const [, result, key, reason] = failure;
        samples.push({ at, key, reason: reason.split(':')[0], noul: null, threshold: null, allow: result === 'fail-open 放行' });
      }
    }
    return samples.reverse();
  } catch {
    return [];
  }
}

export function createDecisionGateHistory({ file, legacyLogFile, now = Date.now, log = () => {} } = {}) {
  let pending = [];
  const store = file ? createJsonStore({
    file, array: true, defaults: () => readLegacySamples(legacyLogFile, now()), log
  }) : null;

  function persist(at) {
    try {
      store.update((rows) => rows.filter((row) => withinDay(row, at)).concat(pending));
      pending = [];
    } catch (error) {
      log(`[decisionGate] 保存评分样本失败：${error?.message ?? error}`);
    }
  }

  if (store?.read().length && !fs.existsSync(file)) persist(now());

  function record(sample) {
    pending.push(sample);
    const at = now();
    pending = pending.filter((row) => withinDay(row, at));
    if (store) persist(at);
  }

  function recent() {
    const at = now();
    return [...(store?.read() ?? []), ...pending].filter((row) => withinDay(row, at)).map((row) => ({ ...row }));
  }

  return { record, recent };
}
