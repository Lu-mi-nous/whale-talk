// model-picker.mjs — 列出本地模型网关的模型，标注可用性，交互式切换机器人模型
//
// 网关换成 qoder-proxy 新端口（8790）后，旧版依赖的 /status 账号池接口没有了，
// 模型名也从 `cn:xxx` / `global:xxx` 变成裸名（DeepSeek-Flash、GLM-5.3 …）。
// 所以本版的可用性只有两档，不假装知道更多：
//   ① 目录可用（零成本）：网关 /v1/models 收录且 enabled，能力字段取网关元数据；
//   ② 实测通过（-p）：对候选各发一条极小的真实请求，以 HTTP 200 为准。
//
// 切换模型复用 switch-realm-model.mjs（显式声明看图能力，不会丢视觉）。
//
// 用法：
//   node model-picker.mjs              # 列表 + 交互选择（终端里直接跑）
//   node model-picker.mjs 3            # 直接切到列表第 3 项（等价于交互输入 3）
//   node model-picker.mjs -p           # 列表时对候选做真实探测（较慢、有极小额消耗）
//   node model-picker.mjs --list       # 只列表不交互
//   node model-picker.mjs --json       # 输出 JSON（供其它脚本消费）
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { NodeApiClient, unwrap } from '../src/dsh-client.js';

const BRIDGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DSH = 'http://127.0.0.1:3080';
const GATEWAY = 'http://127.0.0.1:8790/v1';
const GATEWAY_ROOT = GATEWAY.replace(/\/v1$/, '');
const CONFIG = path.join(BRIDGE_DIR, 'config.json');
const PROVIDER = 'vgw';

const args = process.argv.slice(2);
const PROBE = args.includes('-p') || args.includes('--probe');
const LIST_ONLY = args.includes('--list');
const JSON_OUT = args.includes('--json');
// 位置参数：期望的序号（1-based），来自命令行而非交互输入
const indexArg = args.find((a) => /^\d+$/.test(a));

const pad = (s, n) => {
  const w = [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0);
  return String(s) + ' '.repeat(Math.max(0, n - w));
};
// 推理档列表可能很长（MiniMax 有 5 档），表格里只展示前两档 + 剩余档数
const effortLabel = (list) => {
  if (!list?.length) return '-';
  const shown = list.slice(0, 2).join('/');
  return list.length > 2 ? `${shown}+${list.length - 2}` : shown;
};

// ── ② 真实探测（极小请求）────────────────────────────────────────────────────
async function probe(model) {
  const t0 = Date.now();
  try {
    const r = await fetch(`${GATEWAY}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 16,
        stream: false
      }),
      signal: AbortSignal.timeout(60000)
    });
    const ms = Date.now() - t0;
    if (r.status === 200) return { ok: true, ms };
    let code = '';
    try {
      const j = await r.json();
      code = j.code || j.error?.code || j.error?.message || '';
    } catch {}
    return { ok: false, ms, detail: `HTTP ${r.status}${code ? ' ' + code : ''}` };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, detail: e.message };
  }
}

// ── 目录 + 健康度 ────────────────────────────────────────────────────────────
const [modelsRes, healthRes] = await Promise.all([
  fetch(`${GATEWAY}/models`, { headers: { authorization: 'Bearer local' }, signal: AbortSignal.timeout(30000) }),
  fetch(`${GATEWAY_ROOT}/health`, { signal: AbortSignal.timeout(30000) }).catch(() => null)
]);
if (!modelsRes.ok) {
  console.error(`  ❌ 读网关目录失败：HTTP ${modelsRes.status}（${GATEWAY}）\n`);
  process.exit(1);
}
const catalog = (await modelsRes.json()).data ?? [];
const health = healthRes?.ok ? await healthRes.json().catch(() => null) : null;
if (!catalog.length) {
  console.error(`  ❌ 网关目录为空：${GATEWAY}\n`);
  process.exit(1);
}

// ── DSH 侧：当前 provider 地址 / 已注册模型（读不到就忽略，不影响列表主体）──
const api = new NodeApiClient(DSH, 60000, {
  tokenFile: path.join(BRIDGE_DIR, 'state', 'dsh-web.out.log'),
  keepAlive: false
});
// 关闭 DSH 连接并留一点收尾时间：只 close 就立刻 process.exit 会在 Windows 上
// 触发 libuv 断言（Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)，退出码 127）
const closeApi = async () => {
  await api.shutdown().catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
};
let dshRegistered = new Set();
let dshBaseUrl = '';
try {
  const view = unwrap(await api.settings.describe(), 'settings/describe');
  const vgw = view.namespaces.find((n) => n.ns === 'llm-pi-ai')?.value?.providers?.[PROVIDER];
  dshBaseUrl = String(vgw?.baseURL ?? '');
  dshRegistered = new Set((vgw?.models ?? []).map((m) => m.id).filter(Boolean));
} catch {
  // DSH 没起来时仍可列表，只是不能判断"已注册"
}

const priceOf = (m) => {
  const n = Number(m.price_factor);
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
};
const fmtPrice = (m) => {
  const n = priceOf(m);
  return Number.isFinite(n) ? `x${n.toFixed(2)}` : '-';
};

const rows = catalog
  .map((m) => ({
    id: m.id,
    name: m.name || m.id,
    price: fmtPrice(m),
    priceNum: priceOf(m),
    context: Number(m.context_length) || 0,
    images: m.supports_images === true,
    tools: m.supports_tool_calls === true,
    reasoning: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : [],
    description: m.description || '',
    enabled: m.enabled !== false,
    registered: dshRegistered.has(m.id),
    probe: null
  }))
  .sort((a, b) => a.priceNum - b.priceNum || b.context - a.context || a.id.localeCompare(b.id));

// 真实探测：默认只测前 8 个（按倍率/上下文排序后的候选），控制耗时与消耗
if (PROBE) {
  const targets = rows.filter((r) => r.enabled).slice(0, 8);
  if (!JSON_OUT) console.error(`\n正在真实探测 ${targets.length} 个候选（每个一条极小请求）…\n`);
  for (const r of targets) {
    process.stderr.write(`  探测 ${r.id} … `);
    r.probe = await probe(r.id);
    process.stderr.write(r.probe.ok ? `✅ ${r.probe.ms}ms\n` : `❌ ${r.probe.detail}\n`);
    await new Promise((res) => setTimeout(res, 800));
  }
  rows.sort((a, b) => {
    const av = a.probe ? (a.probe.ok ? 2 : 0) : 1;
    const bv = b.probe ? (b.probe.ok ? 2 : 0) : 1;
    return bv - av || a.priceNum - b.priceNum || b.context - a.context;
  });
}

if (JSON_OUT) {
  console.log(JSON.stringify({ models: rows, health, dshBaseUrl, gateway: GATEWAY }, null, 2));
  await closeApi();
  process.exit(0);
}

// ── 渲染 ─────────────────────────────────────────────────────────────────────
const curCfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const current = curCfg.dsh?.model ?? '';

console.log('');
console.log('  本地网关模型（按倍率 / 上下文排序）');
console.log(`  网关：${GATEWAY}`);
if (health) {
  console.log(`  状态：${health.service ?? 'gateway'} v${health.version ?? '?'} · ${health.accounts_ready ?? '?'}/${health.accounts ?? '?'} 账号就绪 · realm ${health.realm ?? '?'}`
    + (health.quality?.ttft_p50_ms ? ` · TTFT p50 ${(health.quality.ttft_p50_ms / 1000).toFixed(1)}s` : ''));
}
console.log(`  当前机器人模型：${current || '(未配置)'}${dshBaseUrl && dshBaseUrl !== GATEWAY ? `  ⚠️ DSH 仍指向 ${dshBaseUrl}` : ''}`);
if (dshBaseUrl && dshBaseUrl !== GATEWAY) {
  console.log(`  提示：先跑 node scripts/link-gateway.mjs 把 DSH provider 指到 ${GATEWAY}`);
}
console.log('');
console.log(`  ${pad('#', 4)}${pad('模型 ID', 24)}${pad('倍率', 7)}${pad('上下文', 9)}${pad('看图', 6)}${pad('推理档', 12)}状态`);
console.log('  ' + '─'.repeat(94));
rows.forEach((r, i) => {
  let state;
  if (r.probe) state = r.probe.ok ? `✅ 实测通过 ${r.probe.ms}ms` : `❌ 实测失败 ${r.probe.detail}`;
  else if (!r.enabled) state = '目录里已禁用';
  else if (!r.registered) state = '目录可用（DSH 未注册，切换后自动加入）';
  else state = '目录可用 · DSH 已注册';
  const mark = r.id === current ? ' ←当前' : '';
  console.log(
    `  ${pad(i + 1, 4)}${pad(r.id, 24)}${pad(r.price || '-', 7)}${pad(r.context ? r.context / 1000 + 'k' : '-', 9)}${pad(r.images ? '✓' : '✗', 6)}${pad(effortLabel(r.reasoning), 12)}${state}${mark}`
  );
});
console.log('');
console.log('  提示：倍率越低越省积分；机器人是群聊场景，建议优先选看图 ✓ 且倍率低的模型。');
console.log('  提示：目录只能说明"网关照常收录"，不代表此刻上游一定成功；加 -p 可实测（约 1 分钟）。');
console.log('');

if (LIST_ONLY) {
  await closeApi();
  console.log('');
  process.exit(0);
}

// ── 选择目标 ─────────────────────────────────────────────────────────────────
// 序号来源优先级：命令行位置参数 > 交互提示（TTY）> 管道输入（echo 3 | node ...）。
// 三者都没有则只列表退出，不阻塞。
const readLineFromStdin = async () => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((res) => {
      rl.question('  输入序号切换模型（直接回车取消）: ', res);
    });
  } finally {
    rl.close();
  }
};

let answer = indexArg ?? '';
if (!answer) answer = (await readLineFromStdin()).trim();
if (!answer) {
  await closeApi();
  console.log('  已取消。\n');
  process.exit(0);
}
const idx = Number(answer);
if (!Number.isInteger(idx) || idx < 1 || idx > rows.length) {
  await closeApi();
  console.error(`  ❌ 序号无效：${answer}（有效范围 1-${rows.length}）\n`);
  process.exit(1);
}
const target = rows[idx - 1];

if (target.id === current && dshBaseUrl === GATEWAY) {
  await closeApi();
  console.log(`  当前已经是 ${current}，无需切换。\n`);
  process.exit(0);
}
if (target.probe && !target.probe.ok && !indexArg) {
  const rl2 = readline.createInterface({ input: process.stdin, output: process.stdout });
  const go = (await new Promise((res) => rl2.question(`  ⚠️ ${target.id} 实测失败（${target.probe.detail}），仍要切换？[y/N] `, res))).trim().toLowerCase();
  rl2.close();
  if (go !== 'y' && go !== 'yes') {
    await closeApi();
    console.log('  已取消。\n');
    process.exit(0);
  }
}

if (!target.enabled) {
  await closeApi();
  console.error(`  ❌ ${target.id} 在网关目录里是禁用状态，不切换。\n`);
  process.exit(1);
}

await closeApi();
console.log('');
console.log(`  正在切换到 ${target.id} …`);

// 复用 switch-realm-model.mjs：保证显式声明看图能力，不丢视觉
const { spawnSync } = await import('node:child_process');
const sw = spawnSync(process.execPath, [path.join(BRIDGE_DIR, 'scripts', 'switch-realm-model.mjs'), target.id], {
  cwd: BRIDGE_DIR,
  encoding: 'utf8'
});
process.stdout.write(sw.stdout ?? '');
process.stderr.write(sw.stderr ?? '');
if (sw.status !== 0) {
  console.error(`\n  ❌ 切换失败（退出码 ${sw.status}）。配置未改动，可重试。\n`);
  process.exit(sw.status ?? 1);
}

// 重启桥接（守护窗口 → 桥接本体 → 等 :3100 就绪，唯一实现在 scripts/lib/restart-bridge.mjs）
const { restartBridge } = await import('./lib/restart-bridge.mjs');
const { ok } = await restartBridge({ bridgeDir: BRIDGE_DIR });
console.log('');
if (ok) {
  console.log(`  ✅ 已切换到 ${target.id}`);
  console.log('  ✅ 桥接已重启（控制台 http://127.0.0.1:3100 已就绪）');
  console.log('  提示：切换后会新建模型缓存，已有 QQ 会话会在下一条消息时切到新模型。');
} else {
  console.log(`  ⚠️ 配置已切到 ${target.id}，但桥接似乎没起来。`);
  console.log('     请双击桌面「启动QQ机器人.bat」，或查看 state\\bridge.log。');
}
console.log('');
