// list-multimodal.mjs — 列出网关里疑似支持图片输入的模型（含全部字段，看有没有显式模态声明）
const BASE = 'http://127.0.0.1:8790/v1';
const r = await fetch(`${BASE}/models`, { headers: { authorization: 'Bearer local' } });
const j = await r.json();
const all = j.data ?? [];
console.log('模型总数:', all.length);
console.log('\n=== 字段结构（第一个模型）===');
console.log(JSON.stringify(all[0], null, 2));

console.log('\n=== 描述里含"多模态/视觉/vision/image"的模型 ===');
for (const m of all) {
  const d = String(m.description ?? '');
  if (/多模态|视觉|vision|image|omni/i.test(d)) {
    const price = Number.isFinite(Number(m.price_factor)) ? `x${Number(m.price_factor).toFixed(2)}` : '?';
    console.log(`${String(m.id).padEnd(24)} ctx=${String(m.context_length).padEnd(8)} price=${price.padEnd(6)} ${d.slice(0, 60)}`);
  }
}
