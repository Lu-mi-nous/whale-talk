// 切换机器人模型（本地网关 :8790 上的裸模型名，如 DeepSeek-Flash / GLM-5.3-Flash）。
//
// 为什么不用 scripts/set-model.mjs：那个脚本在网关目录里查不到模型时会把能力降级成
// input:[text]，群里发图就瞎；这里一律按网关 /v1/models 的真实元数据声明
// contextWindow / input / reasoningEfforts，查不到就拒绝切换，不猜。
//
// 用法：node scripts/switch-realm-model.mjs DeepSeek-Flash
//
// 会改四处：DSH provider(gateway 地址/模型目录)、DSH 默认模型、桥接 config.json
// （dsh.model 与主动轮换阈值）。改完不重启桥接——桌面 model-picker 会做，
// 手动跑时请自己重启，新会话才生效。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeApiClient, unwrap } from '../src/dsh-client.js';

const BRIDGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DSH = 'http://127.0.0.1:3080';
const GATEWAY = 'http://127.0.0.1:8790/v1';
const CONFIG = path.join(BRIDGE_DIR, 'config.json');
const PROVIDER = 'vgw';
const KEEP_MODELS = 4;
const MAX_TOKENS = 32768;

const NEW_MODEL = String(process.argv[2] ?? '').trim();
if (!NEW_MODEL) {
  console.error('用法：node scripts/switch-realm-model.mjs <模型ID>');
  process.exit(1);
}

// 1) 网关模型元数据（能力字段的唯一来源）
let catalog;
try {
  const r = await fetch(`${GATEWAY}/models`, {
    headers: { authorization: 'Bearer local' },
    signal: AbortSignal.timeout(30000)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  catalog = (await r.json()).data ?? [];
} catch (error) {
  console.error(`❌ 读不到网关目录 ${GATEWAY}/models：${error.message}`);
  process.exit(1);
}
const meta = catalog.find((m) => m.id === NEW_MODEL);
if (!meta) {
  console.error(`❌ 网关目录里没有 ${NEW_MODEL}。可选：${catalog.map((m) => m.id).join(', ')}`);
  process.exit(1);
}
if (meta.enabled === false) {
  console.error(`❌ ${NEW_MODEL} 在网关目录里是禁用状态`);
  process.exit(1);
}

const ctx = Number(meta.context_length) || 200000;
const supportsImages = meta.supports_images === true;
const listedEfforts = Array.isArray(meta.reasoning_efforts) ? meta.reasoning_efforts : [];
console.log(`采用网关元数据：上下文 ${ctx} | maxTokens ${MAX_TOKENS} | 看图 ${supportsImages ? '✓' : '✗'}`
  + ` | 推理档 ${listedEfforts.join('/') || '(无)'}`);
if (!supportsImages) console.warn('⚠️  该模型声明为纯文本，群里发图将无法识别');

// 2) 读 DSH 当前 provider
const api = new NodeApiClient(DSH, 60000, {
  tokenFile: path.join(BRIDGE_DIR, 'state', 'dsh-web.out.log'),
  keepAlive: false
});
const closeApi = async () => {
  await api.shutdown().catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
};
let view;
try {
  view = unwrap(await api.settings.describe(), 'settings/describe');
} catch (error) {
  await closeApi();
  console.error(`❌ 读不到 DSH 设置（DSH 没起来或启动令牌过期）：${error.message}`);
  process.exit(1);
}
const piAi = view.namespaces.find((n) => n.ns === 'llm-pi-ai');
const provider = piAi?.value?.providers?.[PROVIDER] ?? {};
const existing = Array.isArray(provider.models) ? provider.models : [];
const providerDefaultReasoning = String(provider.reasoning ?? '').trim();

const entryOf = (id) => {
  const m = catalog.find((x) => x.id === id);
  const entry = {
    id,
    name: m?.name || id,
    contextWindow: Number(m?.context_length) || 200000,
    maxTokens: MAX_TOKENS,
    input: m?.supports_images === true ? ['text', 'image'] : ['text']
  };
  const efforts = Array.isArray(m?.reasoning_efforts) ? m.reasoning_efforts : [];
  if (efforts.length) entry.reasoningEfforts = Object.fromEntries(efforts.map((e) => [e, e]));
  return entry;
};

// 保留原有模型（去掉重复项），新模型置顶，最多 KEEP_MODELS 个。
// 老条目里已经不在新网关目录的名字（cn:xxx）不再保留——它们在新网关上不存在。
const keep = existing
  .filter((m) => m.id !== NEW_MODEL && catalog.some((x) => x.id === m.id))
  .map((m) => entryOf(m.id));
const merged = [entryOf(NEW_MODEL), ...keep].slice(0, KEEP_MODELS);

const ops = [
  { op: 'set', path: ['providers', PROVIDER, 'baseURL'], value: GATEWAY },
  { op: 'set', path: ['providers', PROVIDER, 'models'], value: merged }
];
// provider 级默认推理档如果新模型不支持，DSH 会在选模型时直接拒；顺手清掉，
// 否则切过去每一轮都报 "does not support reasoning effort"。
if (providerDefaultReasoning && !(merged[0].reasoningEfforts ?? {})[providerDefaultReasoning]) {
  ops.push({ op: 'unset', path: ['providers', PROVIDER, 'reasoning'] });
  console.log(`⚠️  新模型不支持 provider 默认推理档 ${providerDefaultReasoning}，已清除该默认档`);
}

try {
  unwrap(await api.settings.mutate('llm-pi-ai', ops), 'settings/mutate');
  console.log(`✅ DSH 模型目录：${merged.map((m) => m.id).join(', ')}`);
  unwrap(await api.settings.update('agent-default-model', { provider: PROVIDER, model: NEW_MODEL }), 'settings/update');
  console.log(`✅ DSH 默认模型 → ${PROVIDER}/${NEW_MODEL}`);
} catch (error) {
  await closeApi();
  console.error(`❌ 写 DSH 设置失败：${error.message}`);
  process.exit(1);
}

// 3) 桥接 config.json
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const before = cfg.dsh?.model ?? '';
cfg.dsh = cfg.dsh || {};
cfg.dsh.provider = PROVIDER;
cfg.dsh.model = NEW_MODEL;
cfg.dsh.reasoningEffort = '';
cfg.socialV2 = cfg.socialV2 || {};
cfg.socialV2.contextMemory = cfg.socialV2.contextMemory || {};
cfg.socialV2.contextMemory.gatewayUrl = GATEWAY;
// 主动轮换按真实窗口算：声明 1M 会让 180K 的模型在轮换前就 prompt_too_long
cfg.socialV2.contextMemory.modelLimitTokens = ctx;
// 摘要器模型失效（旧网关的 cn:xxx）时跟着主模型走，别让记忆总结静默降级
const sumBefore = cfg.socialV2.contextMemory.model || '';
if (!catalog.some((m) => m.id === sumBefore)) cfg.socialV2.contextMemory.model = NEW_MODEL;
fs.writeFileSync(CONFIG, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
console.log(`✅ 桥接 config.json：${before || '(空)'} → ${cfg.dsh.model}（modelLimitTokens=${ctx}，摘要器=${cfg.socialV2.contextMemory.model}）`);

// 4) 回读确认
try {
  const after = unwrap(await api.settings.describe(), 'settings/describe');
  const p = after.namespaces.find((n) => n.ns === 'llm-pi-ai')?.value?.providers?.[PROVIDER];
  const d = after.namespaces.find((n) => n.ns === 'agent-default-model')?.value;
  const ok = p?.baseURL === GATEWAY && d?.model === NEW_MODEL && p?.models?.[0]?.id === NEW_MODEL;
  console.log(ok ? '✅ 回读一致（DSH 即时生效；桥接重启后新会话使用该模型）' : '⚠️ 回读值与预期不一致，请检查 DSH 日志');
} catch (error) {
  console.log(`⚠️ 回读失败：${error.message}`);
}
await closeApi();
