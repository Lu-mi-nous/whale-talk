import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCoverRenderer, probeCoverRuntime } from './worker.js';

const titleKey = (title) => title.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');
const ranges = { seconds: [5, 120], steps: [10, 50], backing: [0, 100] };
// 已人工核对的版本沿用 AstrBot 本地原调翻唱的 verified_sources.json。
const recordings = new Map([
  ['雨爱（司凤版）', { query: 'BV1i2h96bEwj', chorusStart: 73 }],
  ['多索雷斯假日（司凤版）', { query: 'BV18MHy6wEXp' }],
  ['朋友的酒（司凤版）', { query: 'BV1ExpA6aE3U' }],
  ['Zombies on Your Lawn（司凤版）', { query: 'BV1vDHE6qEa4' }]
].map(([title, recording]) => [titleKey(title), recording]));

function settingValue(key, kind, value) {
  if (kind === 'switch') {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw new Error('翻唱开关必须为开或关');
  }
  const text = String(value ?? '').trim();
  if (kind === 'number') {
    const [min, max] = ranges[key];
    const number = Number(text);
    if (!text || !Number.isInteger(number) || number < min || number > max) {
      throw new Error(`请输入 ${min} 到 ${max} 之间的整数`);
    }
    return number;
  }
  if (kind === 'select' && !['auto', 'cuda', 'cpu'].includes(text)) throw new Error('翻唱设备可选 auto、cuda 或 cpu');
  return text;
}

export function create(ctx) {
  let lifecycle;
  let job;
  const worker = createCoverRenderer({ script: fileURLToPath(new URL('./render.py', import.meta.url)) });
  const settings = () => ctx.config.get() || {};

  ctx.console?.registerConfigItems?.([
    ['enabled', '启用本地原调翻唱', 'switch', false],
    ['runtimeDir', '翻唱运行目录', 'text', '', '留空时使用项目旁 AstrBot 的 data/cover_runtime。目录内含 Python 环境和模型。'],
    ['referenceAudio', '参考音色 WAV', 'text', '', '留空时使用 CosyVoice3 带的达妮娅参考音频。'],
    ['seconds', '默认片段秒数', 'number', 24, '范围 5–120 秒。'],
    ['steps', '换声推理步数', 'number', 30],
    ['backing', '伴奏音量百分比', 'number', 90],
    ['device', '推理设备', 'select', 'auto', '', ['auto', 'cuda', 'cpu']]
  ].map(([key, label, kind, fallback, doc, options]) => ({
    key, label, kind, group: '翻唱', doc,
    options: options?.map((value) => ({ value, label: value })),
    get: () => settings()[key] ?? fallback,
    set: (value) => ctx.config.set(key, settingValue(key, kind, value))
  })));

  function status() {
    const config = settings();
    if (!lifecycle || config.enabled !== true) return { ok: false, error: '本地原调翻唱未开启，可在控制台的插件配置中启用。' };
    return probeCoverRuntime(ctx.root, config);
  }

  async function render(source, request, send, { signal } = {}) {
    const ready = status();
    if (!ready.ok) throw new Error(ready.error);
    if (job) throw new Error('正在处理另一条翻唱。');
    const signals = signal ? [lifecycle.signal, signal] : [lifecycle.signal];
    const activeSignal = AbortSignal.any(signals);
    job = worker(path.resolve(source), ready, request, send, activeSignal);
    try { return await job; }
    finally { job = null; }
  }

  return {
    start() {
      lifecycle = new AbortController();
      if (settings().enabled === true) {
        const ready = status();
        ctx.log(ready.ok ? '本地翻唱资源已就绪' : ready.error);
      }
    },
    async stop() {
      lifecycle?.abort();
      lifecycle = null;
      await job?.catch(() => {});
    },
    status,
    resolve(source) { return recordings.get(titleKey(source)) ?? { query: source }; },
    render
  };
}
