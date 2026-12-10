// 回归测试：取图排除 AI 生成图（2026-11-08 用户要求「取图时排除AI生成标签」）。
//
// 覆盖三层防线：
//   1) 标签硬排除 isAiGenerated / isAiTagged（独立于质量门，质量门关了也生效）
//   2) 三个图源适配器在入库前各挡一道（safebooru 扫全部标签域 / yandere 标签串 /
//      pixiv 的 aiType=2 接口字段——pixiv 用户标签「AI生成」打得很不全，接口字段才可靠）
//   3) fetchFromSources 中央兜底（未来新增源忘写 AI 检查也有网）
//
// 夹具字段形态按适配器注释里记录的真实 API 结构构造（danbooru 的 tag_string_* 五域、
// moeboru 的空格分隔 tags 字符串、pixiv ajax 搜索的 illustManga.data 条目）；
// safebooru 的 HTTP 用临时替换 globalThis.fetch 模拟（fetchJson 无注入点）。
import assert from 'node:assert/strict';
import { checkQuality, isAiGenerated, isAiTagged, LOW_QUALITY_TAGS } from '../plugins/images/lib/image-quality.js';
import { safebooru, yandere, pixiv, fetchFromSources } from '../plugins/images/lib/image-sources.js';

let pass = 0, fail = 0;
const check = (n, c, e = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? '  ' + e : ''}`); };

// ── 1) 硬排除判定 ─────────────────────────────────────────────
console.log('── AI 标签判定（必须拦） ──');
for (const tags of [['ai-generated'], ['ai_generated'], ['ai-assisted'], ['ai_assisted'], ['ai-created'],
  ['AI生成'], ['novelai'], ['stable_diffusion'], ['1girl', 'ai-generated'], ['cat', 'AI 生成']]) {
  check(`标签 ${JSON.stringify(tags)} 判为 AI`, isAiGenerated({ tags }) === true);
}
check('aiType=2 判为 AI（pixiv 接口字段，无标签也拦）', isAiGenerated({ tags: ['1girl'], aiType: 2 }) === true);
check('质量门拒绝 ai-assisted（LOW_QUALITY_TAGS 补齐）', checkQuality({ tags: ['ai-assisted'], source: 'safebooru' }).ok === false,
  JSON.stringify(checkQuality({ tags: ['ai-assisted'], source: 'safebooru' })));
check('质量门拒绝 novelai', checkQuality({ tags: ['novelai'], source: 'safebooru' }).ok === false);
check('LOW_QUALITY_TAGS 含四个 AI 变体', ['ai-generated', 'ai_generated', 'ai-assisted', 'ai_assisted'].every((t) => LOW_QUALITY_TAGS.has(t)));

console.log('── 正常标签（必须放行，防误伤） ──');
for (const tags of [['1girl', 'cat'], ['ai'], ['ais'], ['aiarticle'], ['ai_长裙'], ['portrait', 'scenery'], ['aimer']]) {
  check(`标签 ${JSON.stringify(tags)} 不是 AI`, isAiGenerated({ tags }) === false);
}
check('aiType=1 不拦', isAiGenerated({ tags: ['1girl'], aiType: 1 }) === false);
check('无 tags 字段不拦', isAiGenerated({}) === false);
check('isAiTagged 接受空格连接的标签串', isAiTagged('cat ai_generated') === true && isAiTagged('cat dog') === false);

// ── 2) 适配器入库前拦截 ───────────────────────────────────────
console.log('── safebooru 适配器（stub 全局 fetch） ──');
const sbPost = (id, general, extra = {}) => ({
  id, rating: 'g', score: 50, width: 1200, height: 1600, file_size: 500000,
  file_url: `https://sb.example.invalid/${id}.png`, large_file_url: `https://sb.example.invalid/${id}.png`,
  source: '', created_at: '2026-11-01T00:00:00+00:00',
  tag_string_general: general, tag_string_character: '', tag_string_copyright: '', tag_string_artist: 'artist a',
  ...extra
});
const sbFixture = [
  sbPost(1, 'cat 1girl'),
  sbPost(2, 'cat ai-generated 1girl'),
  sbPost(3, 'cat 1girl', { tag_string_meta: 'ai-assisted' }),
  sbPost(4, 'cat 1girl')
];
{
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => sbFixture });
    const out = await safebooru.fetchList({ tags: ['cat'], limit: 10, order: 'new' });
    check('4 条里只放行 2 条无 AI 标记的', out.length === 2, `got ${out.length}`);
    check('拦下的是带 ai 标记的那两条', out.every((e) => !/ai[-_]/.test(e.tags.join(' '))));
    // 走 fetchFromSources（quality:false 关掉质量门）验证硬排除独立生效
    const agg = await fetchFromSources({ safebooru: { enabled: true } }, { tags: ['cat'], limit: 10, quality: false });
    check('质量门关闭时 AI 图仍被硬排除', agg.entries.length === 2, `got ${agg.entries.length}`);
    // 适配器层已拦下的不会流到中央网（拦得越早越好），所以 notes 里没有 AI 行——
    // 中央网 + notes 只对「适配器没拦的」（如 pixiv 只带 AI生成 用户标签的）兜底。
    check('适配器拦下后中央网无重复剔除记录', !agg.qualityNotes.some((n) => n.includes('AI 生成剔除')), agg.qualityNotes.join(' / '));
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log('── yandere 适配器（jsonFetch 注入） ──');
{
  const yFixture = [
    { id: 11, rating: 's', score: 20, tags: 'cat 1girl', author: 'a', sample_url: 'https://yd.example.invalid/11.jpg', sample_width: 1200, sample_height: 1600, sample_file_size: 400000, created_at: 1794000000 },
    { id: 12, rating: 's', score: 20, tags: 'cat ai_generated', author: 'a', sample_url: 'https://yd.example.invalid/12.jpg', sample_width: 1200, sample_height: 1600, sample_file_size: 400000, created_at: 1794000000 },
    { id: 13, rating: 's', score: 20, tags: 'cat 1girl', author: 'a', sample_url: 'https://yd.example.invalid/13.jpg', sample_width: 1200, sample_height: 1600, sample_file_size: 400000, created_at: 1794000000 }
  ];
  const out = await yandere.fetchList({ tags: ['cat'], limit: 10, jsonFetch: async () => yFixture });
  check('yandere 3 条里放行 2 条', out.length === 2, `got ${out.map((e) => e.id).join(',')}`);
  check('yandere 拦掉 ai_generated', out.every((e) => e.id !== 'yandere:12'));
}

console.log('── pixiv 适配器（aiType 接口字段） ──');
{
  const pxItem = (id, aiType) => ({
    id, aiType, xRestrict: 0,
    url: `https://i.pximg.net/c/250x250_80_a2/img-master/img/2026/11/01/00/00/00/${id}_p0_square1200.jpg`,
    userName: '画师', userId: '83739', width: 1200, height: 1600,
    tags: ['テスト'], createDate: '2026-11-01T00:00:00+09:00'
  });
  const jsonFetch = async (url) => {
    if (String(url).includes('/ajax/search/')) return { body: { illustManga: { data: [pxItem(21, 1), pxItem(22, 2)] } } };
    throw new Error(`意外请求 ${url}`);
  };
  const rawFetch = async () => 200;
  const out = await pixiv.fetchList({ tags: ['テスト'], limit: 10, jsonFetch, rawFetch });
  check('pixiv 搜索 2 条里放行 1 条（aiType=2 被拦）', out.length === 1, `got ${out.map((e) => e.id).join(',')}`);
  check('留下的是 aiType=1 那张', out[0]?.id === 'pixiv:21');
}

console.log(`\n✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
