import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTextFromSyndicationPost } from '../plugins/x-posts/lib/fetch.mjs';
import { registerSearchTool } from '../plugins/web-search/mcp-tools.js';
import { createXPostReader } from '../src/x-post-read.js';
import { createPluginRuntime } from '../src/plugin-runtime.js';
import { createStickersCommands } from '../src/console/commands/stickers.js';
import { handle as crawlRoute } from '../src/console/routes/11-stickers.js';
import { handle as legacyRoute } from '../src/console/routes/10-images.js';
import { extractMediaFromSegments, segmentsToText } from '../src/pipeline/segments.js';
import { createReplyTargetService } from '../src/pipeline/reply-target.js';
import { isXResourceUrl, parseXPostUrl } from '../src/plugin-api/x-links.js';

// X public syndication response, captured 2026-12-04 from tweet-result?id=1585841080431321088.
// Keep only the relevant fields. Changes to flags and text below exercise the blocking paths offline.
const publicPost = { __typename: 'Tweet', id_str: '1585841080431321088', text: 'the bird is freed' };
const url = `https://x.com/elonmusk/status/${publicPost.id_str}?s=20`;
const key = 'group:42';
const secret = '测试标记仅限审核服务可见';
const textSegment = text => ({ type: 'text', data: { text } });
const card = { type: 'json', data: { data: {
  // com.tencent.tuwen.lua / meta.news is the real QQ card shape in test-fixtures/share-cards.json.
  app: 'com.tencent.tuwen.lua', meta: { news: { title: secret, desc: secret, jumpUrl: url,
    preview: 'https://example.com/preview.jpg' } }
} } };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-x-review-'));
fs.writeFileSync(path.join(root, 'package.json'), '{"version":"0.7.1"}');
const runtime = createPluginRuntime({ root, only: ['content-review'],
  dirs: [fileURLToPath(new URL('../plugins/', import.meta.url))] });
await runtime.start();

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}`, error); }
}

function scenario(options = {}) {
  let time = 1800000000000;
  let messageId = 200;
  const fetched = [], reviewed = [], generic = [];
  const answers = questions => Object.fromEntries(Object.keys(questions).map(name => [name, { noul: 0.02 }]));
  const monitor = { async readPostText(id) {
    fetched.push(id);
    return readTextFromSyndicationPost(options.payload ?? publicPost, id);
  } };
  const reader = createXPostReader({
    root, now: () => time, env: {}, getContentReview: () => runtime.contentReview,
    getMonitor: () => options.disabled ? null : monitor,
    getConfig: () => ({ xMonitor: { review: options.review }, socialV2: { replyGate: { decisionGate: {
      apiKey: options.noKey ? '' : 'fixture-key', endpoint: 'https://invalid.example/decisions', model: 'other'
    } } } }),
    callGoogle: async request => {
      reviewed.push(request);
      const scores = answers(request.questions);
      return options.google ? options.google(scores) : { answers: scores };
    }
  });
  const api = createStickersCommands({
    sessions: { getSocialV2State: () => ({}) },
    media: { readXPost: reader.read, crawlUrl: async address => {
      generic.push(address);
      return { kind: 'page', text: 'normal website' };
    } }
  });
  async function crawl(body = {}, headers = { 'x-agent-token': 'fixture' }) {
    let response;
    await crawlRoute({ method: 'POST', headers }, null, new URL('http://bridge.invalid/api/socialV2/crawl'), {
      readBody: async () => ({ key, url, mode: 'text', ...body }),
      sendJson: (json, status = 200) => { response = { json, status }; },
      readModels: { stickers: {} }, commands: { stickers: api },
      agentTokenOk: (_, token) => token === 'fixture', v2SessionAllowed: () => true, v2ToolEnabled: () => true
    });
    return response;
  }
  const observe = (message, extra = {}) => reader.observe({ key, event: {
    group_id: 42, user_id: 1, self_id: 2, message_id: messageId++, message
  }, ...extra });
  return { observe, crawl, fetched, reviewed, generic, advance: ms => { time += ms; } };
}

try {
  await check('裸链接、只 @、起哄、否定和第三方称呼均没有读取许可或网络访问', async () => {
    for (const [text, mentions] of [[url, []], [url, ['2']], [`笑死 ${url}`, []],
      [`不要打开 ${url}`, []], [`帮我看看 ${url}`, ['99']], [`“帮我看看” ${url}`, []]]) {
      const s = scenario();
      assert.equal(s.observe(text, { mentions }), '');
      assert.equal((await s.crawl()).json.reason, 'x-request-required');
      assert.deepEqual([s.fetched.length, s.reviewed.length, s.generic.length], [0, 0, 0]);
    }
  });

  await check('X 文本、QQ 卡片标题、封面和直连图只留下占位', async () => {
    assert.equal(await segmentsToText([textSegment(url), card]), '[X 链接][X 链接]');
    assert.deepEqual(extractMediaFromSegments([card, { type: 'image', data: { url: 'https://pbs.twimg.com/media/a.jpg' } }]), []);
    const s = scenario();
    assert.equal(s.observe([card]), '');
    assert.equal((await s.crawl()).status, 403);
    assert.equal(s.fetched.length, 0);
  });

  await check('真实明确请求经过现有 QQ 工具，Google 审查后才返回同一份正文', async () => {
    const s = scenario();
    assert.match(s.observe([textSegment('帮我看看这条讲了什么'), card]), /明确请求读取 X 原帖/);
    assert.equal(s.fetched.length, 0);
    const { status, json } = await s.crawl();
    assert.equal(status, 200);
    assert.equal(json.text, publicPost.text);
    assert.equal(json.text, s.reviewed[0].input);
    assert.equal(s.reviewed[0].endpoint, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.equal(s.reviewed[0].model, 'gemini-decision-1');
    assert.deepEqual(s.fetched, [publicPost.id_str]);
    assert.deepEqual(s.generic, []);
  });

  await check('引用只从同群查到的原消息提取目标，别群引用和转贴的请求文案均无效', async () => {
    const service = createReplyTargetService({ bot: { getMessage: async () => ({ group_id: 42,
      sender: { user_id: 9 }, message: [card] }) }, segmentsToText, extractForwardIds: () => [], seenForwardIds: new Map() });
    const inGroup = await service.resolveReplyInfo('group', '42', '8', '2');
    assert.equal(inGroup.text, '[X 链接]');
    assert.deepEqual(inGroup.xReadTargets, [url]);
    assert.equal(await service.resolveReplyInfo('group', '43', '8', '2'), null);
    const s = scenario();
    assert.match(s.observe('这条说了什么？', { quotedXReadTargets: inGroup.xReadTargets }), /明确请求/);
    assert.equal((await s.crawl({ key: 'group:43' })).status, 403);
    assert.equal((await s.crawl()).json.text, publicPost.text);
  });

  await check('会话、原帖和代理身份都要匹配，许可只使用一次', async () => {
    const s = scenario();
    assert.match(s.observe(`${url}，请总结这条`), /qq_crawl_web mode=text/);
    assert.equal((await s.crawl({}, {})).status, 403);
    assert.equal((await s.crawl({}, { 'x-agent-token': 'forged' })).status, 403);
    assert.equal((await s.crawl({ key: 'group:99' })).status, 403);
    assert.equal((await s.crawl({ url: 'https://x.com/user/status/999' })).status, 403);
    assert.equal((await s.crawl({ mode: 'images' })).status, 403);
    assert.equal(s.fetched.length, 0);
    const calls = await Promise.all([s.crawl(), s.crawl()]);
    assert.deepEqual(calls.map(r => r.status).sort(), [200, 403]);
    assert.equal(s.fetched.length, 1);
  });

  await check('多个目标、短链、过期请求和伪造意图不触发读取', async () => {
    const s = scenario();
    assert.match(s.observe(`帮我看看 ${url} https://x.com/user/status/999`), /多条/);
    assert.match(s.observe('帮我看看 https://t.co/abcdef'), /需要原帖/);
    assert.equal((await s.crawl({ requested: true })).status, 403);
    s.observe(`翻译一下 ${url}`);
    s.advance(301000);
    assert.equal((await s.crawl()).status, 403);
    assert.equal(s.fetched.length, 0);
  });

  await check('原帖放在请求前后均可，直接读取和翻译的明确短句也能识别', () => {
    for (const text of [`看这个链接 ${url}`, `读这个 ${url}`, `summarize ${url}`, `${url}，帮我看看这条啥意思`]) {
      assert.match(scenario().observe(text), /明确请求读取 X 原帖/);
    }
  });

  await check('配置关闭、缺 Google 密钥、非阻断模式或 X 插件不可用时在拉取之前拦截', async () => {
    for (const opts of [{ review: { enabled: false } }, { review: { mode: 'warn' } }, { noKey: true }, { disabled: true }]) {
      const s = scenario(opts);
      s.observe(`帮我看看 ${url}`);
      assert.equal((await s.crawl()).status, 503);
      assert.deepEqual([s.fetched.length, s.reviewed.length], [0, 0]);
    }
  });

  await check('命中平台标记、本地规则或 Google 门限时，原文不进入工具结果', async () => {
    const payload = { ...publicPost, text: secret };
    for (const [opts, googleCalls] of [
      [{ payload: { ...payload, possibly_sensitive: true } }, 0],
      [{ payload, review: { blockedDomains: ['x.com'] } }, 0],
      [{ payload, google: answers => ({ answers: { ...answers, porn: { noul: 0.2 } } }) }, 1]
    ]) {
      const s = scenario(opts);
      s.observe(`读取这条 ${url}`);
      const result = await s.crawl();
      assert.equal(result.json.reason, 'review-blocked');
      assert.equal(s.reviewed.length, googleCalls);
      assert.ok(!JSON.stringify(result).includes(secret));
    }
  });

  await check('Google 返回不完整、回显原文的异常或超时，全部拒绝返回内容', async () => {
    for (const google of [() => ({ answers: { porn: { noul: 0.02 } } }),
      () => { throw new Error(secret); }, () => new Promise(() => {})]) {
      const s = scenario({ payload: { ...publicPost, text: secret }, review: { timeoutMs: 1000 }, google });
      s.observe(`打开 ${url}`);
      const result = await s.crawl();
      assert.equal(result.status, 503);
      assert.equal(s.reviewed[0].input, secret);
      assert.ok(!JSON.stringify(result).includes(secret));
    }
    const audit = fs.readFileSync(path.join(root, 'state', 'x-monitor', 'review-audit.jsonl'), 'utf8');
    assert.ok(!audit.includes(secret));
  });

  await check('长文只返回实际通过审查的片段，丢弃引用内容与媒体', async () => {
    const s = scenario({ payload: { ...publicPost, text: '测试通过片段' + secret, quoted_tweet: { text: secret },
      mediaDetails: [{ media_url_https: 'https://pbs.twimg.com/a.png' }] }, review: { maxChars: 6 } });
    s.observe(`看看 ${url}`);
    const result = await s.crawl();
    assert.equal(result.json.text, '测试通过片段');
    assert.equal(result.json.text, s.reviewed[0].input);
    assert.equal(result.json.truncated, true);
    assert.ok(!JSON.stringify(result).includes(secret));
  });

  await check('源响应的帖子 ID、敏感字段形态和 URL 一律校验', () => {
    assert.equal(readTextFromSyndicationPost({ ...publicPost, id_str: '99' }, publicPost.id_str), null);
    assert.equal(readTextFromSyndicationPost({ ...publicPost, possibly_sensitive: 'false' }, publicPost.id_str), null);
    assert.equal(readTextFromSyndicationPost({ __typename: 'TweetTombstone' }, publicPost.id_str), null);
    assert.equal(parseXPostUrl(url).id, publicPost.id_str);
    assert.equal(parseXPostUrl(`https://mobile.twitter.com/user/status/${publicPost.id_str}`).id, publicPost.id_str);
    assert.equal(parseXPostUrl(`https://fixupx.com/user/status/${publicPost.id_str}`), null);
    assert.equal(isXResourceUrl('https://x.com.evil.invalid/'), false);
  });

  await check('通用搜索拒绝 X 目标、过滤可识别的 X 摘要，普通网页爬取仍通过', async () => {
    let handler, searches = 0;
    registerSearchTool({ mcp: { registerTool: (_name, _description, _schema, fn) => { handler = fn; } } }, {
      sanitizeQuery: text => text, describeEngines: () => '', searchWeb: async () => {
        searches++;
        return { query: '一般新闻', results: [{ url, title: secret }, { url: 'https://example.com', title: '正常结果' }] };
      }
    });
    assert.equal((await handler({ query: `site:"x.com" ${publicPost.id_str}` })).isError, true);
    assert.equal(searches, 0);
    const normal = await handler({ query: '一般新闻' });
    assert.match(normal.content[0].text, /正常结果/);
    assert.ok(!normal.content[0].text.includes(secret));
    const s = scenario();
    assert.equal((await s.crawl({ url: 'https://example.com/' })).json.text, 'normal website');
    assert.equal(s.fetched.length, 0);
  });

  await check('旧按账号入口即使打开开关也不能把未审查的帖子送进群聊', async () => {
    let status;
    await legacyRoute({ method: 'POST', headers: { 'x-agent-token': 'fixture' } }, null,
      new URL('http://bridge.invalid/api/socialV2/fetch-x-posts'), {
        readBody: async () => ({ key, handle: 'elonmusk' }), sendJson: (_body, code) => { status = code; },
        readModels: { images: {} }, commands: { images: { fetchXPosts: () => assert.fail('legacy bypass') } },
        agentTokenOk: () => true, v2SessionAllowed: () => true, v2ToolEnabled: () => true
      });
    assert.equal(status, 403);
  });
} finally {
  await runtime.stop();
  const relative = path.relative(os.tmpdir(), root);
  if (/^qq-x-review-[^/\\]+$/.test(relative)) fs.rmSync(root, { recursive: true, force: true });
}

console.log(`${failed ? '❌' : '✅'} ${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
