// 回归测试：B 站取歌候选歌单卡片渲染、发图替代纯文字及失败回退。
import assert from 'node:assert/strict';
import {
  MUSIC_CARD_WIDTH,
  buildMusicCardHtml,
  normalizeBiliCoverUrl,
  renderMusicCard,
  findBrowser
} from '../plugins/bili/lib/music-card.js';
import { createBiliMusic } from '../plugins/bili/lib/music.js';
import { createBiliMusicDispatch } from '../src/pipeline/bili-music.js';
import { createBiliApi } from '../src/bili-api.js';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    fail++;
    console.log(`FAIL  ${name}  ${error?.message ?? error}`);
  }
}

console.log('── 1. 封面 URL 规范化与安全拦截 ──');
await check('合法 B 站封面规范化为 https 并附加轻量缩略图后缀', () => {
  assert.equal(
    normalizeBiliCoverUrl('//i0.hdslb.com/bfs/archive/abc123.jpg'),
    'https://i0.hdslb.com/bfs/archive/abc123.jpg@240w_150h_1c.jpg'
  );
  assert.equal(
    normalizeBiliCoverUrl('http://i1.hdslb.com/bfs/archive/abc123.png@100w.png'),
    'https://i1.hdslb.com/bfs/archive/abc123.png@100w.png'
  );
});

await check('非 B 站域、内网地址或含凭据/端口的封面 URL 必须拦截', () => {
  assert.equal(normalizeBiliCoverUrl('http://127.0.0.1/a.jpg'), '');
  assert.equal(normalizeBiliCoverUrl('https://evil.example.com/a.jpg'), '');
  assert.equal(normalizeBiliCoverUrl('https://user:pass@i0.hdslb.com/a.jpg'), '');
  assert.equal(normalizeBiliCoverUrl('https://i0.hdslb.com:8443/a.jpg'), '');
  assert.equal(normalizeBiliCoverUrl('file:///etc/passwd'), '');
});

console.log('\n── 2. HTML 模板安全转义与两种模式 ──');
await check('标题、UP 主、搜索词中的特殊字符严格转义（防 XSS）', () => {
  const html = buildMusicCardHtml({
    query: '<script>alert(1)</script>',
    mode: 'voice',
    morePages: true,
    specificVideo: true,
    entries: [
      { bvid: 'BV1234567890', page: 1, title: '<img src=x onerror=1> "晴天"', owner: 'UP&<测试>', durationSec: 269 }
    ]
  });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=1&gt; &quot;晴天&quot;'));
  assert.ok(html.includes('UP&amp;&lt;测试&gt;'));
  assert.ok(html.includes('4:29'));
  assert.ok(html.includes('仅展示前 10 个分 P'));
  assert.ok(html.includes('回复 1'));
  assert.ok(html.includes('1 下载'));
});

await check('文件下载模式切换标题与操作提示', () => {
  const html = buildMusicCardHtml({
    query: '晴天',
    mode: 'file',
    entries: [{ bvid: 'BV1234567890', page: 1, title: '晴天', owner: '周杰伦', durationSec: 269 }]
  });
  assert.ok(html.includes('B 站下载 · 候选歌单'));
  assert.ok(html.includes('下载 M4A 音频文件'));
});

console.log('\n── 3. 点歌派发：发卡片时不重复发纯文字，失败自动回退 ──');
await check('sendImage 可用且渲染成功时只发卡片图、不发纯文字选单', async () => {
  const sentTexts = [];
  const sentImages = [];
  const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  const music = createBiliMusic({
    enabled: () => true,
    find: async () => ({
      entries: [
        { bvid: 'BV1234567890', cid: 1, page: 1, title: '晴天（原版）', owner: '音乐台', cover: '', durationSec: 269 },
        { bvid: 'BV1234567891', cid: 2, page: 1, title: '晴天（Live）', owner: '现场号', cover: '', durationSec: 301 }
      ]
    }),
    renderCard: async (sel) => {
      assert.equal(sel.query, '晴天');
      assert.equal(sel.entries.length, 2);
      return fakePng;
    },
    prepare: async (track, mode, send) => send({ path: 'mock', name: 'a.m4a', mode, title: track.title })
  });
  music.start();
  const dispatch = createBiliMusicDispatch({
    biliApi: createBiliApi({ getCapability: () => ({ music }) }),
    getAuth: () => ({}),
    isAllowed: () => true,
    isTokenFused: () => false,
    sendQueue: { enqueue: (k, fn) => Promise.resolve().then(fn) },
    sendText: (kind, id, text) => sentTexts.push({ key: `${kind}:${id}`, text }),
    sendImage: (key, buf, info) => sentImages.push({ key, buf, info }),
    sendVoice: async () => ({}),
    sendFile: async () => ({})
  });
  const handled = await dispatch.handleChat({
    key: 'group:10001',
    event: { user_id: 20001, self_id: 9, message: [{ type: 'text', data: { text: '取歌 晴天' } }] }
  });
  assert.equal(handled, true);
  assert.equal(sentImages.length, 1);
  assert.equal(sentImages[0].buf, fakePng);
  assert.equal(sentImages[0].info?.label, '［B站取歌］候选歌单卡片');
  assert.equal(sentTexts.length, 0, '发出歌单卡片后不得再重复发送纯文字候选列表');
});

await check('卡片渲染返回 null 或抛错时自动回退纯文字选单', async () => {
  const sentTexts = [];
  const sentImages = [];
  const music = createBiliMusic({
    enabled: () => true,
    find: async () => ({
      entries: [
        { bvid: 'BV1234567890', cid: 1, page: 1, title: '夜曲', owner: '歌手', durationSec: 226 }
      ]
    }),
    renderCard: async () => { throw new Error('headless crashed'); },
    prepare: async () => ({})
  });
  music.start();
  const dispatch = createBiliMusicDispatch({
    biliApi: createBiliApi({ getCapability: () => ({ music }) }),
    getAuth: () => ({}),
    isAllowed: () => true,
    isTokenFused: () => false,
    sendQueue: { enqueue: (k, fn) => Promise.resolve().then(fn) },
    sendText: (kind, id, text) => sentTexts.push(text),
    sendImage: (key, buf) => sentImages.push(buf),
    sendVoice: async () => ({}),
    sendFile: async () => ({})
  });
  await dispatch.handleChat({
    key: 'group:10001',
    event: { user_id: 20001, self_id: 9, message: [{ type: 'text', data: { text: '取歌 夜曲' } }] }
  });
  assert.equal(sentImages.length, 0);
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0], /1\. 夜曲/);
});

console.log('\n── 4. 真实无头浏览器 PNG 渲染烟测 ──');
if (findBrowser()) {
  await check('真实 Chrome/Edge 产出合法尺寸的 PNG Buffer', async () => {
    const png = await renderMusicCard({
      query: '晴天',
      mode: 'voice',
      entries: [
        { bvid: 'BV1xx411c7mD', page: 1, title: '周杰伦 - 晴天（高音质无损版）', owner: '华语金曲馆', cover: '', durationSec: 269 },
        { bvid: 'BV1yy411c7mE', page: 1, title: '晴天 - 吉他弹唱翻唱', owner: '指弹小能手', cover: '', durationSec: 245 }
      ]
    });
    assert.ok(Buffer.isBuffer(png), '应返回 PNG Buffer');
    assert.ok(png.length > 5000, `PNG 过小: ${png.length}`);
    assert.equal(png.readUInt32BE(16), MUSIC_CARD_WIDTH);
    assert.ok(png.readUInt32BE(20) > 200);
  });
} else {
  console.log('SKIP  本机未检测到 Chrome/Edge，跳过真实渲染烟测');
}

console.log(fail ? `❌ ${pass} 通过 / ${fail} 失败` : `✅ ${pass} 通过 / 0 失败`);
process.exit(fail ? 1 : 0);
