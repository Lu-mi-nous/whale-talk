// 回归测试：插件与后台模块 Token 用量上报（x-posts 翻译 / content-review 模型审核 / decisionGate / ctx.tokenUsage）。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTranslator } from '../plugins/x-posts/lib/translate.mjs';
import { create as createXPosts } from '../plugins/x-posts/index.js';
import { create as createContentReview } from '../plugins/content-review/index.js';
import { createPluginContext } from '../src/plugins/context.js';
import { createDecisionGate } from '../src/pipeline/decision-gate.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-plugin-token-'));

// 本地 mock OpenAI 兼容网关（供 x-posts 翻译测试）
let gatewayMode = 'ok';
let gatewayHits = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    gatewayHits += 1;
    if (gatewayMode === 'error') {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('bad gateway');
      return;
    }
    const j = JSON.parse(body || '{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: j.model || 'DeepSeek-Flash',
      choices: [{ message: { content: '你好世界' } }],
      usage: {
        prompt_tokens: 150,
        prompt_cache_hit_tokens: 50,
        completion_tokens: 25,
        completion_tokens_details: { reasoning_tokens: 5 }
      }
    }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

try {
  console.log('── 1. x-posts 翻译上报 token 用量 ──');
  {
    const recorded = [];
    const tr = createTranslator({
      statePath: path.join(tmp, 'trans.json'),
      gatewayUrl: baseUrl,
      model: 'DeepSeek-Flash',
      onUsage: (usage, meta) => recorded.push({ usage, meta })
    });

    // 中文原文跳过翻译，不上报
    const zh = await tr.translate('这是一段纯中文测试文本，不需要翻译', { id: 'p-zh' });
    check('纯中文跳过且不记 token', zh === '' && recorded.length === 0 && gatewayHits === 0);

    // 外文请求网关：准确拆分未缓存输入与缓存读、输出、推理与模型名
    const en1 = await tr.translate('Hello world from X timeline!', { id: 'p-1' });
    check('外文翻译成功并上报 usage', en1 === '你好世界'
      && recorded.length === 1
      && recorded[0].usage.input === 100
      && recorded[0].usage.cacheRead === 50
      && recorded[0].usage.output === 25
      && recorded[0].usage.reasoning === 5
      && recorded[0].usage.model === 'DeepSeek-Flash'
      && recorded[0].usage.status === 'ok'
      && recorded[0].usage.hasUsage === true,
      JSON.stringify(recorded[0]));

    // 命中本地缓存不再调用网关、不重复记账
    const en1Cached = await tr.translate('Hello world from X timeline!', { id: 'p-1' });
    check('翻译命中缓存不重复计费', en1Cached === '你好世界' && recorded.length === 1 && gatewayHits === 1);

    // 网关报错记 gateway-error
    gatewayMode = 'error';
    const failed = await tr.translate('Another English post to trigger 502 error', { id: 'p-2' });
    check('翻译网关失败记录 gateway-error', failed === ''
      && recorded.length === 2
      && recorded[1].usage.status === 'gateway-error'
      && recorded[1].usage.hasUsage === false,
      JSON.stringify(recorded[1]));
    gatewayMode = 'ok';
  }

  console.log('\n── 2. 插件上下文 ctx.tokenUsage.record 接线（x-posts / content-review）──');
  {
    const events = [];
    const loadManifest = (id) => JSON.parse(fs.readFileSync(new URL(`../plugins/${id}/manifest.json`, import.meta.url), 'utf8'));
    const makeCtx = (id) => createPluginContext({
      manifest: loadManifest(id),
      dir: path.join(tmp, id),
      root: tmp,
      getConfig: () => ({}),
      services: {
        tokenUsage: {
          record: (pluginId, usage, meta) => events.push({ pluginId, usage, meta })
        }
      }
    });

    // x-posts 通过 ctx.tokenUsage 上报
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
      xMonitor: { gatewayUrl: baseUrl, translateModel: 'DeepSeek-Flash' }
    }));
    fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
    const xPlugin = createXPosts(makeCtx('x-posts'));
    await xPlugin.monitor._translator(xPlugin.monitor.loadConfig()).translate('Fresh English tweet for plugin ctx test', { id: 'ctx-1' });
    check('x-posts 插件通过 ctx.tokenUsage.record 上报到宿主', events.length === 1
      && events[0].pluginId === 'x-posts'
      && events[0].usage.input === 100
      && events[0].usage.cacheRead === 50,
      JSON.stringify(events[0]));

    // content-review 在 modelReview 返回 usage 时上报，且无 usage 时不报错
    const reviewPlugin = createContentReview(makeCtx('content-review'));
    await reviewPlugin.reviewText('hello content', {
      cfg: { enabled: true, mode: 'warn' },
      modelReview: async () => ({
        decision: 'allow',
        categories: [],
        reason: 'ok',
        model: 'review-mini',
        usage: { prompt_tokens: 80, prompt_cache_hit_tokens: 20, completion_tokens: 12 }
      })
    });
    check('content-review 插件在模型审核返回 usage 时上报到宿主', events.length === 2
      && events[1].pluginId === 'content-review'
      && events[1].usage.input === 60
      && events[1].usage.cacheRead === 20
      && events[1].usage.output === 12
      && events[1].usage.model === 'review-mini',
      JSON.stringify(events[1]));

    // 未注入 tokenUsage 服务时静默忽略不崩
    const bareCtx = createPluginContext({
      manifest: { id: 'bare', version: '1.0.0', permissions: [] },
      dir: path.join(tmp, 'bare'),
      root: tmp
    });
    let threw = false;
    try { bareCtx.tokenUsage.record({ input: 1 }); } catch { threw = true; }
    check('未注入 tokenUsage 服务时调用安全不抛错', !threw);
  }

  console.log('\n── 3. decisionGate 上报 Gemini Decisions API 输入 token ──');
  {
    const dgEvents = [];
    const gate = createDecisionGate({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'gemini-decision-1',
          answers: { should_reply: { noul: 0.85, confidence: 0.9 } },
          usage: { total_input_tokens: 420 }
        })
      }),
      onUsage: (usage, meta) => dgEvents.push({ usage, meta })
    });
    const res = await gate.evaluate({
      cfg: { socialV2: { replyGate: { decisionGate: { enabled: true, apiKey: 'test-key', threshold: 0.5 } } } },
      key: 'group:123',
      reason: 'anyMessage',
      st: { unread: [{ sender: '群友', plain: '有人吗', time: Date.now() }], recentMessages: [] }
    });
    check('decisionGate 放行并上报 input tokens 与模型名', res.allow === true
      && dgEvents.length === 1
      && dgEvents[0].usage.input === 420
      && dgEvents[0].usage.output === 0
      && dgEvents[0].usage.model === 'gemini-decision-1'
      && dgEvents[0].meta.category === 'background',
      JSON.stringify(dgEvents[0]));
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
