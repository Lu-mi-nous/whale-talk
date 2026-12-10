// 通用 HTML 正文提取与反爬挑战页识别（web-html-extract.js）单元测试。
import assert from 'node:assert/strict';
import {
  HTML_READ_CHARS,
  HTML_TEXT_MAX_CHARS,
  decodeHtmlEntities,
  isHtmlResponse,
  isAntiBotChallengePage,
  htmlToReadableText,
  extractReadableHtml,
} from '../src/web-html-extract.js';

let pass = 0;
let fail = 0;

function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    fail++;
    console.error(`FAIL  ${name}: ${err?.message || err}`);
  }
}

check('isHtmlResponse 区分 HTML 与 JSON / 纯文本 API', () => {
  assert.equal(isHtmlResponse('text/html; charset=UTF-8', '<!DOCTYPE html><html></html>'), true);
  assert.equal(isHtmlResponse('application/xhtml+xml', '<html></html>'), true);
  assert.equal(isHtmlResponse('application/json; charset=utf-8', '{"query":{"pages":[]}}'), false);
  assert.equal(isHtmlResponse('text/plain', 'hello world'), false);
  assert.equal(isHtmlResponse('', '<!doctype html><html><body>hi</body></html>'), true);
  assert.equal(isHtmlResponse('', '{"ok":true}'), false);
});

check('必须拦截：Anubis/Sisyphus（PRTS 站内搜索）、Cloudflare、百度验证页', () => {
  const sisyphusHtml = `<!DOCTYPE html><html lang="en"><head><title>Making sure you&#39;re not a bot!</title></head><body><script id="sisyphus_challenge" type="application/json">{"challenge":"abc"}</script></body></html>`;
  assert.equal(isAntiBotChallengePage(sisyphusHtml, 'https://sisyphus.prts.wiki/?redir=https%3a%2f%2fprts.wiki%2findex.php'), true);
  assert.equal(isAntiBotChallengePage(sisyphusHtml, 'https://example.com/'), true);
  assert.equal(isAntiBotChallengePage('<html><title>Just a moment...</title><body>Enable JavaScript and cookies</body></html>', 'https://zh.moegirl.org.cn/'), true);
  assert.equal(isAntiBotChallengePage('<html><title>百度安全验证</title></html>', 'https://www.baidu.com/'), true);
});

check('必须放行：正常 PRTS 词条页与普通新闻页不被误判为挑战页', () => {
  const normalPrts = '<!DOCTYPE html><html class="client-nojs" lang="zh-Hans-CN"><head><title>绮良 - PRTS - 玩家共同构筑的明日方舟中文Wiki</title></head><body><div id="mw-content-text">绮良是五星特种干员</div></body></html>';
  assert.equal(isAntiBotChallengePage(normalPrts, 'https://prts.wiki/w/%E7%BB%AE%E8%89%AF'), false);
});

check('MediaWiki（PRTS 实测形态）：剥离超大 head/script/style，保留信息框与正文', () => {
  const hugeScript = 'RLCONF=' + JSON.stringify({ pad: 'x'.repeat(25000) }) + ';';
  const hugeCss = '.mailitembox{width:295px;}'.repeat(1200);
  const html = `<!DOCTYPE html>
<html class="client-nojs" lang="zh-Hans-CN">
<head>
  <meta charset="UTF-8">
  <title>绮良 - PRTS - 玩家共同构筑的明日方舟中文Wiki</title>
  <meta name="description" content="明日方舟干员绮良档案资料">
  <script>${hugeScript}</script>
</head>
<body>
  <div id="mw-navigation"><nav>首页 干员一览 菜单杂项</nav></div>
  <div id="mw-content-text" class="mw-body-content">
    <div class="mw-parser-output">
      <style>${hugeCss}</style>
      <h2>基础档案<span class="mw-editsection">[编辑]</span></h2>
      <table class="wikitable">
        <tr><th>代号</th><td>绮良</td></tr>
        <tr><th>生日</th><td>11月29日</td></tr>
        <tr><th>种族</th><td>阿戈尔</td></tr>
      </table>
      <p>绮良是来自东国的五星特种干员，喜欢打游戏。</p>
      <p>拥有极高的物理和法术闪避以及持续自回血能力，可以在高危位置独自作战。</p>
    </div>
  </div>
  <div id="catlinks">分类：五星干员 | 特种干员</div>
</body>
</html>`;

  const out = extractReadableHtml(html);
  assert.equal(out.kind, 'html-page');
  assert.equal(out.extractedFrom, 'mediawiki');
  assert.equal(out.title, '绮良 - PRTS - 玩家共同构筑的明日方舟中文Wiki');
  assert.equal(out.description, '明日方舟干员绮良档案资料');
  assert.ok(out.text.includes('生日 | 11月29日'), `应保留信息框生日字段，实际：${out.text}`);
  assert.ok(out.text.includes('代号 | 绮良'));
  assert.ok(out.text.includes('五星特种干员'));
  assert.equal(out.text.includes('RLCONF'), false, '不得残留 head 内联脚本');
  assert.equal(out.text.includes('mailitembox'), false, '不得残留内联 CSS');
  assert.equal(out.text.includes('[编辑]'), false, '应去除 MediaWiki 编辑链接噪音');
  assert.equal(out.text.includes('分类：五星干员'), false, '应截断 catlinks 尾部导航');
  assert.ok(out.text.length < 1000, '提取结果应远小于原始 50KB HTML');
});

check('普通 HTML5 页面优先提取 <main> / <article>，极简页面回退 <body>', () => {
  const articleHtml = `<html><head><title>测试文章</title></head><body>
    <header>全站导航条 首页 登录 注册</header>
    <main>
      <h1>主标题</h1>
      <p>${'这是一段足够长的正文内容，用来验证 main 容器提取不会漏掉核心段落。'.repeat(5)}</p>
    </main>
    <footer>版权所有 2026</footer>
  </body></html>`;
  const a = extractReadableHtml(articleHtml);
  assert.equal(a.extractedFrom, 'main');
  assert.ok(a.text.includes('主标题'));
  assert.equal(a.text.includes('全站导航条'), false);
  assert.equal(a.text.includes('版权所有'), false);

  const simpleHtml = `<!doctype html><html><head><title>Example Domain</title></head><body><div><h1>Example Domain</h1><p>This domain is for use in illustrative examples.</p></div></body></html>`;
  const s = extractReadableHtml(simpleHtml);
  assert.equal(s.title, 'Example Domain');
  assert.ok(s.text.includes('Example Domain'));
  assert.ok(s.text.includes('illustrative examples'));
});

check('未闭合的截断 <style>/<script> 不泄露，实体解码与截断不破坏 UTF-16 代理对', () => {
  const truncatedCss = '<div>正文第一行</div><style>.broken{color:red;background:url(x)';
  const cleaned = htmlToReadableText(truncatedCss);
  assert.equal(cleaned, '正文第一行');

  assert.equal(decodeHtmlEntities('A &amp; B &lt;3&#39;s &#x4E2D;&#25991;'), "A & B <3's 中文");

  const emojiHtml = `<html><body><p>${'😀'.repeat(60)}</p></body></html>`;
  const sliced = extractReadableHtml(emojiHtml, { maxChars: 25 });
  assert.equal(sliced.truncated, true);
  assert.equal(Array.from(sliced.text).length, 25);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(sliced.text), false);
  assert.ok(HTML_READ_CHARS >= 200_000 && HTML_TEXT_MAX_CHARS <= 12_000);
});

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
