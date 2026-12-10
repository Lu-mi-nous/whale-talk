// link-gateway.mjs — 把机器人的模型后端指向本地模型网关（默认 http://127.0.0.1:8790/v1）
//
// 为什么单独一个脚本：网关端口换过（7863 → 8790），而 DSH provider、桥接 config.json、
// 上下文摘要器、X 翻译插件各自有一份默认地址。只改一处会出现「主模型走了新网关、
// 摘要/翻译还在连旧端口」的静默降级。这里一次改完，并把实际生效值打印出来。
//
// 用法：
//   node link-gateway.mjs                         # 默认 8790，模型沿用当前（不存在则 DeepSeek-Flash）
//   node link-gateway.mjs http://127.0.0.1:8790/v1
//   node link-gateway.mjs http://127.0.0.1:8790/v1 --model GLM-5.3-Flash
//   node link-gateway.mjs --dry-run               # 只打印计划，不写 DSH / config.json
//
// 做的事：
//   ① 探测网关 /v1/models（+ /health，有就显示账号池）；
//   ② 重写 DSH `llm-pi-ai.providers.vgw` 的 displayName/baseURL/模型目录（能力取自网关元数据）；
//   ③ 更新 `agent-default-model` 与桥接 config.json（dsh.model / contextMemory 网关与模型）。
//
// 注意：DSH 设置走 0.2 的 `/api/settings/{describe,mutate,update}`，需要启动令牌
// （state/dsh-web.out.log，和桥接用同一份）；改完 DSH 侧即时生效，桥接需要重启。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeApiClient, unwrap } from '../src/dsh-client.js';

const BRIDGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(BRIDGE_DIR, 'config.json');
const DSH = 'http://127.0.0.1:3080';
const PROVIDER = 'vgw';
const MAX_TOKENS = 32768;

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run') || argv.includes('--dry');
const modelArg = (() => {
  const i = argv.indexOf('--model');
  return i >= 0 ? String(argv[i + 1] || '').trim() : '';
})();
const GATEWAY = String(argv.find((a) => /^https?:\/\//.test(a)) || 'http://127.0.0.1:8790/v1').replace(/\/+$/, '');
const GATEWAY_ROOT = GATEWAY.replace(/\/v1$/, '');

const log = (...a) => console.log(...a);
const die = (msg) => { console.error(`❌ ${msg}`); process.exit(1); };

// ── ① 网关探测 ───────────────────────────────────────────────────────────────
let catalog;
try {
  const r = await fetch(`${GATEWAY}/models`, {
    headers: { authorization: 'Bearer local' },
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) die(`网关 ${GATEWAY}/models 返回 HTTP ${r.status}`);
  catalog = (await r.json()).data ?? [];
} catch (error) {
  die(`连不上网关 ${GATEWAY}：${error.message}`);
}
if (!catalog.length) die(`网关 ${GATEWAY} 的模型目录是空的`);

const health = await (async () => {
  try {
    const r = await fetch(`${GATEWAY_ROOT}/health`, { signal: AbortSignal.timeout(8000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
})();

// 目录里 enabled=false 的模型不写进 DSH：网关照常列出但拒绝调用，注册了只会误导
const usable = catalog.filter((m) => m.enabled !== false);
const MODEL_IDS = new Set(usable.map((m) => m.id));
const byPrice = [...usable].sort((a, b) =>
  (Number(a.price_factor) || 99) - (Number(b.price_factor) || 99)
  || (Number(b.context_length) || 0) - (Number(a.context_length) || 0));
const FALLBACK = 'DeepSeek-Flash';

const cfgBefore = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const currentModel = String(cfgBefore.dsh?.model ?? '');

// 默认模型优先级：--model > 当前仍存在 > DeepSeek-Flash > 目录最便宜的
const chosen = modelArg || (MODEL_IDS.has(currentModel) ? currentModel : '')
  || (MODEL_IDS.has(FALLBACK) ? FALLBACK : byPrice[0].id);
if (!MODEL_IDS.has(chosen)) die(`网关目录里没有 ${chosen}（可选：${[...MODEL_IDS].join(', ')}）`);
const chosenMeta = catalog.find((m) => m.id === chosen);

// 摘要器模型尽量保持不变；当前值不在新目录里才退回 DeepSeek-Flash / 主模型
const summarizerBefore = cfgBefore.socialV2?.contextMemory?.model || '';
const summarizer = MODEL_IDS.has(summarizerBefore) ? summarizerBefore
  : (MODEL_IDS.has(FALLBACK) ? FALLBACK : chosen);

// ── 模型条目：能力字段全部取网关真实元数据，不猜 ─────────────────────────────
const entryOf = (m) => {
  const entry = {
    id: m.id,
    name: m.name || m.id,
    // 网关的 context_length 是该模型真正接收的输入上限；context_windows 里的 1M 只是
    // 上游可选窗口，客户端按 1M 声明会先撞上 180K 的硬限制。
    contextWindow: Number(m.context_length) || 200000,
    maxTokens: MAX_TOKENS,
    input: m.supports_images === true ? ['text', 'image'] : ['text']
  };
  // Auto / Fast 这类模型不提供推理档位；缺省不写（写空表会和 provider 默认档冲突）
  const efforts = m.reasoning_efforts ?? m.reasoningEfforts;
  if (Array.isArray(efforts) && efforts.length) {
    entry.reasoningEfforts = Object.fromEntries(efforts.map((e) => [e, e]));
  }
  return entry;
};
const models = usable.map(entryOf);

const port = (() => { try { return new URL(GATEWAY).port; } catch { return ''; } })();
const displayName = `本地网关(${port || GATEWAY})${catalog.every((m) => m.supports_images === true) ? '·看图' : ''}`;

// ── ② DSH 设置 ───────────────────────────────────────────────────────────────
const api = new NodeApiClient(DSH, 60000, { tokenFile: path.join(BRIDGE_DIR, 'state', 'dsh-web.out.log'), keepAlive: false });
// 关闭 mux 连接并留一点收尾时间：close 后立刻 process.exit 会在 Windows 上触发 libuv 断言
const closeApi = async () => {
  await api.shutdown().catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
};
let view;
try {
  view = unwrap(await api.settings.describe(), 'settings/describe');
} catch (error) {
  die(`读不到 DSH 设置（DSH 没起来，或 state/dsh-web.out.log 里的启动令牌过期）：${error.message}`);
}
const pi = view.namespaces.find((n) => n.ns === 'llm-pi-ai');
const providerBefore = pi?.value?.providers?.[PROVIDER] ?? null;
if (!providerBefore) {
  log(`⚠️ DSH 里没有 provider ${PROVIDER}，将新建一份（api=openai-completions，密钥引用 LOCAL_MODEL_API_KEY）。`);
}
const defaultBefore = view.namespaces.find((n) => n.ns === 'agent-default-model')?.value ?? {};

log('');
log(`  网关：${GATEWAY}`);
if (health) {
  log(`  状态：${health.service ?? 'gateway'} v${health.version ?? '?'} · ${health.accounts_ready ?? '?'}/${health.accounts ?? '?'} 账号就绪 · realm ${health.realm ?? '?'}`);
}
log(`  模型目录：${catalog.length} 个`);
log(`  当前模型：${currentModel || '(未配置)'} → ${chosen}${chosenMeta?.description ? `（${chosenMeta.description}）` : ''}`);
log(`  摘要器模型：${summarizerBefore || '(默认)'} → ${summarizer}`);
log(`  provider：${providerBefore?.baseURL ?? '(新建)'} → ${GATEWAY}`);
log('');

if (dryRun) {
  log('  --dry-run：以下仅预览，不写任何配置。');
  log(JSON.stringify(models, null, 2));
  await closeApi();
  process.exit(0);
}

const ops = [
  { op: 'set', path: ['providers', PROVIDER, 'api'], value: 'openai-completions' },
  { op: 'set', path: ['providers', PROVIDER, 'apiKeyEnv'], value: 'LOCAL_MODEL_API_KEY' },
  { op: 'set', path: ['providers', PROVIDER, 'displayName'], value: displayName },
  { op: 'set', path: ['providers', PROVIDER, 'baseURL'], value: GATEWAY },
  { op: 'set', path: ['providers', PROVIDER, 'models'], value: models }
];
try {
  unwrap(await api.settings.mutate('llm-pi-ai', ops), 'settings/mutate llm-pi-ai');
  unwrap(await api.settings.update('agent-default-model', { provider: PROVIDER, model: chosen }), 'settings/update agent-default-model');
} catch (error) {
  die(`写 DSH 设置失败：${error.message}`);
}
log(`  ✅ DSH provider ${PROVIDER} → ${GATEWAY}（${models.length} 个模型，${displayName}）`);
log(`  ✅ DSH 默认模型 → ${PROVIDER}/${chosen}`);

// ── ③ 桥接 config.json ───────────────────────────────────────────────────────
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
cfg.dsh = cfg.dsh || {};
cfg.dsh.provider = PROVIDER;
cfg.dsh.model = chosen;
if (!('reasoningEffort' in cfg.dsh)) cfg.dsh.reasoningEffort = '';
cfg.socialV2 = cfg.socialV2 || {};
cfg.socialV2.contextMemory = cfg.socialV2.contextMemory || {};
cfg.socialV2.contextMemory.gatewayUrl = GATEWAY;
cfg.socialV2.contextMemory.model = summarizer;
// 主动轮换阈值必须跟真实模型窗口一致：写 1M 会在 180K 模型上等不到轮换就 prompt_too_long
cfg.socialV2.contextMemory.modelLimitTokens = Number(chosenMeta?.context_length) || 200000;
fs.writeFileSync(CONFIG, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
log(`  ✅ config.json：dsh.model=${chosen} · contextMemory=${GATEWAY} / ${summarizer} · modelLimitTokens=${cfg.socialV2.contextMemory.modelLimitTokens}`);

// ── 回读确认 ─────────────────────────────────────────────────────────────────
try {
  const after = unwrap(await api.settings.describe(), 'settings/describe');
  const p = after.namespaces.find((n) => n.ns === 'llm-pi-ai')?.value?.providers?.[PROVIDER];
  const d = after.namespaces.find((n) => n.ns === 'agent-default-model')?.value;
  const okBase = p?.baseURL === GATEWAY;
  const okDefault = d?.provider === PROVIDER && d?.model === chosen;
  const okModels = (p?.models?.length ?? 0) === models.length;
  log('');
  log(`  回读：baseURL=${p?.baseURL} · 默认=${d?.provider}/${d?.model} · 模型数=${p?.models?.length}`);
  log(okBase && okDefault && okModels ? '  ✅ 已生效（DSH 即时；桥接重启后新会话生效）' : '  ⚠️ 回读值与预期不一致，请检查 DSH 日志');
} catch (error) {
  log(`  ⚠️ 回读失败：${error.message}`);
}
await closeApi();
log('');
