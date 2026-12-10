// list-models.mjs — 列出本地网关（:8790）的模型，可切换到指定模型。
//
// 数据源与可用性口径统一由 model-picker.mjs 提供（读 /v1/models 与 /health），
// 不再维护第二份 realm//status 逻辑——旧网关的 /status 账号池接口在新网关上已经没有了。
//
// 用法：
//   node scripts/list-models.mjs                     列出全部（倍率从低到高）
//   node scripts/list-models.mjs --vision            只看支持看图的（QQ 群发图需要）
//   node scripts/list-models.mjs --probe             对前几个候选发真实请求实测（慢、耗积分）
//   node scripts/list-models.mjs --switch <模型ID|序号>  直接切换（复用 switch-realm-model.mjs）
//   node scripts/list-models.mjs --switch <...> --no-restart   只改配置，不重启桥接
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { restartBridge } from './lib/restart-bridge.mjs';

const BRIDGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PICKER = path.join(BRIDGE_DIR, 'scripts', 'model-picker.mjs');
const SWITCH_SCRIPT = path.join(BRIDGE_DIR, 'scripts', 'switch-realm-model.mjs');

const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const flagValue = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};
const ONLY_VISION = hasFlag('--vision');
const DO_PROBE = hasFlag('--probe');
const NO_RESTART = hasFlag('--no-restart');
const SWITCH_TO = flagValue('--switch');

// 复用 model-picker 的取数与排序：--json 输出 { models, health, dshBaseUrl, gateway }
const pick = spawnSync(process.execPath, [PICKER, '--json', ...(DO_PROBE ? ['-p'] : [])], {
  cwd: BRIDGE_DIR,
  encoding: 'utf8'
});
if (pick.status !== 0) {
  process.stderr.write(pick.stderr ?? '');
  console.error('❌ 读取模型目录失败');
  process.exit(pick.status ?? 1);
}
if (DO_PROBE && pick.stderr) process.stderr.write(pick.stderr);
const { models, health, gateway } = JSON.parse(pick.stdout);
const rows = ONLY_VISION ? models.filter((m) => m.images) : models;

const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0)));
console.log(`\n网关 ${gateway}${health ? ` · ${health.accounts_ready ?? '?'}/${health.accounts ?? '?'} 账号就绪` : ''}`);
console.log(`${pad('#', 4)}${pad('模型ID', 24)}${pad('倍率', 7)}${pad('上下文', 9)}${pad('看图', 6)}状态`);
console.log('─'.repeat(88));
rows.forEach((r, i) => {
  const state = r.probe ? (r.probe.ok ? `✅ ${r.probe.ms}ms` : `❌ ${r.probe.detail}`) : (r.registered ? 'DSH 已注册' : '未注册');
  console.log(`${pad(i + 1, 4)}${pad(r.id, 24)}${pad(r.price || '-', 7)}${pad(r.context ? r.context / 1000 + 'k' : '-', 9)}${pad(r.images ? '✓' : '✗', 6)}${state}`);
});
console.log('\n提示：不带 realm 前缀的裸名就是完整模型 ID；切换只改配置，不猜能力。');

if (!SWITCH_TO) process.exit(0);

// 目标可以是序号（基于上面的展示顺序）或模型 ID
const byIndex = /^\d+$/.test(SWITCH_TO) ? rows[Number(SWITCH_TO) - 1] : null;
const targetId = byIndex ? byIndex.id : SWITCH_TO;
if (!targetId) {
  console.error(`❌ 序号 ${SWITCH_TO} 超出范围（1-${rows.length}）`);
  process.exit(1);
}
if (!models.some((m) => m.id === targetId)) {
  console.error(`❌ 网关目录里没有 ${targetId}`);
  process.exit(1);
}

const sw = spawnSync(process.execPath, [SWITCH_SCRIPT, targetId], { cwd: BRIDGE_DIR, encoding: 'utf8' });
process.stdout.write(sw.stdout ?? '');
process.stderr.write(sw.stderr ?? '');
if (sw.status !== 0) process.exit(sw.status ?? 1);

if (NO_RESTART) {
  console.log('（--no-restart：请手动重启桥接生效）');
} else {
  const { ok } = await restartBridge({ bridgeDir: BRIDGE_DIR });
  if (ok) console.log('  ✅ 桥接已重启（控制台 http://127.0.0.1:3100 已就绪）');
  else console.log('  ⚠️ 配置已切换，但桥接似乎没起来；请手动启动或查看 state\\bridge.log。');
}
