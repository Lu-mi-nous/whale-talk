// list-vision.mjs — 精确列出支持图片输入的模型（supports_images=true）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'http://127.0.0.1:8790/v1';
const r = await fetch(`${BASE}/models`, { headers: { authorization: 'Bearer local' } });
const j = await r.json();
const all = j.data ?? [];

const vision = all.filter((m) => m.supports_images === true);
const noVision = all.filter((m) => m.supports_images !== true);
const price = (m) => (Number.isFinite(Number(m.price_factor)) ? `x${Number(m.price_factor).toFixed(2)}` : '?');

console.log(`支持看图（supports_images=true）: ${vision.length} 个 / 共 ${all.length} 个\n`);
console.log('模型ID'.padEnd(24) + '倍率'.padEnd(8) + '上下文'.padEnd(10) + '工具调用'.padEnd(9) + '名称');
console.log('-'.repeat(95));
for (const m of vision.sort((a, b) => Number(a.price_factor ?? 99) - Number(b.price_factor ?? 99))) {
  const tools = m.supports_tool_calls === true ? '✓' : (m.supports_tool_calls === false ? '✗' : '?');
  console.log(
    String(m.id).padEnd(24) +
    price(m).padEnd(8) +
    String(m.context_length ?? '?').padEnd(10) +
    tools.padEnd(9) +
    String(m.name ?? '')
  );
}
if (noVision.length) console.log(`\n不支持看图: ${noVision.map((m) => m.id).join(', ')}`);

// 当前机器人在用的模型是否还在目录里、是否支持看图
const cfg = JSON.parse(fs.readFileSync(path.join(BRIDGE_DIR, 'config.json'), 'utf8'));
const current = cfg.dsh?.model ?? '';
const cur = all.find((m) => m.id === current);
console.log('\n【当前在用的模型是否支持看图】');
console.log(`  ${current.padEnd(30)} supports_images=${cur ? cur.supports_images : '（不在列表）'}  tool_call=${cur ? cur.supports_tool_calls : '-'}`);
