// set-model.mjs — 一键把 QQ 机器人的模型切到指定模型
//   用法: node scripts/set-model.mjs <模型ID> [--no-restart]
//   例:   node scripts/set-model.mjs DeepSeek-Flash
//
// 兼容入口：真正的切换逻辑统一在 switch-realm-model.mjs（按网关 /v1/models 的真实元数据
// 声明 contextWindow / input / reasoningEfforts）。旧版在这里自己拼 provider 配置，
// 踩过两个坑：① `reasoningEfforts: false` 与 provider 默认档冲突导致 DSH 拒选；
// ② 网关目录里查不到的名字会被降级成 input:[text]，群里发图就瞎。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { restartBridge } from './lib/restart-bridge.mjs';

const BRIDGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modelId = String(process.argv[2] ?? '').trim();
const noRestart = process.argv.includes('--no-restart');
if (!modelId || modelId.startsWith('--')) {
  console.error('用法: node scripts/set-model.mjs <模型ID> [--no-restart]');
  process.exit(1);
}

const sw = spawnSync(process.execPath, [path.join(BRIDGE_DIR, 'scripts', 'switch-realm-model.mjs'), modelId], {
  cwd: BRIDGE_DIR,
  encoding: 'utf8'
});
process.stdout.write(sw.stdout ?? '');
process.stderr.write(sw.stderr ?? '');
if (sw.status !== 0) process.exit(sw.status ?? 1);

if (noRestart) {
  console.log('（--no-restart：请手动重启桥接生效）');
} else {
  const { ok } = await restartBridge({ bridgeDir: BRIDGE_DIR });
  if (ok) console.log('  ✅ 桥接已重启（控制台 http://127.0.0.1:3100 已就绪）');
  else console.log('  ⚠️ 配置已切换，但桥接似乎没起来；请手动启动或查看 state\\bridge.log。');
}
