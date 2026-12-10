// Gemini Decisions API 可选门限（decisionGate）单元测试。
import assert from 'node:assert/strict';
import {
  DEFAULT_DECISION_ENDPOINT,
  DEFAULT_DECISION_MODEL,
  buildDecisionInput,
  callDecisionsApi,
  createDecisionGate,
  normalizeDecisionGateConfig,
  shouldEvaluateDecisionGate
} from '../src/pipeline/decision-gate.js';
import { normalizeReplyGateConfig } from '../src/pipeline/reply-gate.js';
import { CONFIG_DEFAULTS } from '../src/config-defaults.js';
import { validateConfig } from '../src/config-schema.js';

let pass = 0;
let fail = 0;

async function test(name, fn) {
  try {
    await fn();
    pass++;
  } catch (err) {
    fail++;
    console.error(`❌ ${name}:`, err?.stack || err);
  }
}

function makeCfg(overrides = {}) {
  return {
    socialV2: {
      replyGate: {
        enabled: true,
        decisionGate: {
          enabled: true,
          apiKey: 'test-gemini-key',
          threshold: 0.55,
          timeoutMs: 2000,
          gateDirect: false,
          ...overrides
        }
      }
    }
  };
}

function makeState() {
  return {
    recentMessages: [
      { seq: 1, senderName: '群友A', text: '今天天气不错', isSelf: false, time: 1000 },
      { seq: 2, senderName: '示例昵称A', text: '确实挺暖和的', isSelf: true, time: 2000 }
    ],
    unread: [
      { seq: 3, senderName: '群友B', text: '哈哈哈', isSelf: false, time: 3000 }
    ]
  };
}

await test('默认配置禁用 decisionGate 且通过 schema 校验', () => {
  assert.equal(CONFIG_DEFAULTS.socialV2.replyGate.decisionGate.enabled, false);
  const res = validateConfig(CONFIG_DEFAULTS);
  assert.equal(res.errors.length, 0);
  assert.equal(res.unknown.length, 0);
});

await test('normalizeDecisionGateConfig 与 normalizeReplyGateConfig 边界裁剪', () => {
  const norm = normalizeDecisionGateConfig({
    enabled: true,
    threshold: 1.5,
    timeoutMs: 50,
    recentLimit: -3,
    unreadLimit: 99
  });
  assert.equal(norm.enabled, true);
  assert.equal(norm.threshold, 0.99);
  assert.equal(norm.timeoutMs, 300);
  assert.equal(norm.recentLimit, 0);
  assert.equal(norm.unreadLimit, 30);

  const rg = normalizeReplyGateConfig({
    decisionGate: { enabled: true, apiKey: 'abc', threshold: 0.7 }
  });
  assert.equal(rg.decisionGate.enabled, true);
  assert.equal(rg.decisionGate.apiKey, 'abc');
  assert.equal(rg.decisionGate.threshold, 0.7);
});

await test('shouldEvaluateDecisionGate 放行规则：关闭/手动/豁免/直呼', () => {
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg({ enabled: false }), reason: 'anyMessage' }),
    { evaluate: false, why: 'decision-gate-disabled' }
  );
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg(), reason: 'anyMessage', manual: true }),
    { evaluate: false, why: 'manual' }
  );
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg(), reason: 'bootstrap' }),
    { evaluate: false, why: 'exempt-bootstrap' }
  );
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg(), reason: 'atMention' }),
    { evaluate: false, why: 'direct-bypass-atMention' }
  );
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg(), reason: 'speaker:群主' }),
    { evaluate: false, why: 'direct-bypass-speaker' }
  );
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg({ gateDirect: true }), reason: 'atMention' }),
    { evaluate: true, why: 'eligible' }
  );
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg(), reason: 'anyMessage' }),
    { evaluate: true, why: 'eligible' }
  );
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg(), reason: 'replyCheck' }),
    { evaluate: true, why: 'eligible' }
  );
  assert.deepEqual(
    shouldEvaluateDecisionGate({ cfg: makeCfg(), reason: 'startupBackfill' }),
    { evaluate: true, why: 'eligible' }
  );
});

await test('buildDecisionInput 去重 unread 并携带上下文', () => {
  const st = {
    recentMessages: [
      { seq: 1, senderName: '甲', text: '旧消息1', isSelf: false },
      { seq: 2, senderName: '乙', text: '新消息2', isSelf: false, atSelf: true }
    ],
    unread: [
      { seq: 2, senderName: '乙', text: '新消息2', isSelf: false, atSelf: true }
    ]
  };
  const input = buildDecisionInput({
    key: 'group:123',
    reason: 'anyMessage',
    st,
    botNames: ['示例昵称A', '大肥鱼']
  });
  assert.match(input, /ChatType: group \(group:123\)/);
  assert.match(input, /BotNames: 示例昵称A \/ 大肥鱼/);
  assert.match(input, /RecentHistory:\n- 甲: 旧消息1/);
  assert.match(input, /UnreadMessages:\n- 乙 \[@机器人\]: 新消息2/);

  // 含 emoji 截断或孤立代理项时不产生非法 UTF-16 半对（避免上游 JSON 语法报错 400）
  const emojiText = '😠'.repeat(210) + '\uD83D坏代理项';
  const safeInput = buildDecisionInput({
    key: 'group:123',
    reason: 'poke',
    st: { unread: [{ seq: 9, senderName: '丙', text: emojiText, isSelf: false }] },
    botNames: ['示例昵称A']
  });
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(safeInput), false);

  // 真实时间戳场景：附带 CurrentTime 以及每条消息的发送时刻和相对年龄
  const refNow = new Date(2026, 11, 8, 1, 33, 15).getTime();
  const staleGifTime = new Date(2026, 11, 8, 0, 15, 21).getTime();
  const timedInput = buildDecisionInput({
    key: 'group:1000000002',
    reason: 'proactiveCheck',
    now: refNow,
    st: {
      recentMessages: [
        { seq: 5151, senderName: '甲', text: '昨晚的旧话题', isSelf: false, time: new Date(2026, 11, 7, 22, 9, 0).getTime() },
        { seq: 5152, senderName: '群友I', text: '[图片]', isSelf: false, time: staleGifTime }
      ],
      unread: [
        { seq: 5152, senderName: '群友I', text: '[图片]', isSelf: false, time: staleGifTime }
      ]
    },
    botNames: ['大肥鱼']
  });
  assert.match(timedInput, /CurrentTime: 2026-12-08 01:33/);
  assert.match(timedInput, /12-07 22:09 · 3小时24分前/);
  assert.match(timedInput, /00:15 · 1小时17分前/);
});

await test('缺少 apiKey 时 fail-open 放行并仅告警一次', async () => {
  const logs = [];
  let called = 0;
  const gate = createDecisionGate({
    env: {},
    log: (m) => logs.push(m),
    fetchImpl: async () => {
      called++;
      return { ok: true, json: async () => ({}) };
    }
  });
  const cfg = makeCfg({ apiKey: '' });
  const r1 = await gate.evaluate({ cfg, key: 'group:1', reason: 'anyMessage', st: makeState() });
  const r2 = await gate.evaluate({ cfg, key: 'group:1', reason: 'anyMessage', st: makeState() });
  assert.equal(r1.allow, true);
  assert.equal(r1.why, 'missing-api-key');
  assert.equal(r2.allow, true);
  assert.equal(called, 0);
  assert.equal(logs.length, 1);
});

await test('支持从 GEMINI_API_KEY 环境变量读取密钥', async () => {
  let seenKey = '';
  const gate = createDecisionGate({
    env: { GEMINI_API_KEY: 'env-key-123' },
    fetchImpl: async (url, init) => {
      seenKey = init.headers['x-goog-api-key'];
      return {
        ok: true,
        json: async () => ({
          answers: { should_reply: { type: 'noul', noul: 0.2, confidence: 0.8 } },
          usage: { total_input_tokens: 42 }
        })
      };
    }
  });
  const res = await gate.evaluate({
    cfg: makeCfg({ apiKey: '' }),
    key: 'group:1',
    reason: 'anyMessage',
    st: makeState()
  });
  assert.equal(seenKey, 'env-key-123');
  assert.equal(res.allow, false);
  assert.equal(res.why, 'decision-block');
  assert.equal(res.prob, 0.2);
  assert.equal(gate.snapshot().blocked, 1);
  assert.equal(gate.snapshot().totalInputTokens, 42);
});

await test('noul >= threshold 放行，< threshold 拦截', async () => {
  let nextNoul = 0.82;
  const gate = createDecisionGate({
    fetchImpl: async (url, init) => {
      assert.equal(url, DEFAULT_DECISION_ENDPOINT);
      const body = JSON.parse(init.body);
      assert.equal(body.model, DEFAULT_DECISION_MODEL);
      assert.equal(body.questions.should_reply.type, 'noul');
      return {
        ok: true,
        json: async () => ({
          answers: { should_reply: { type: 'noul', noul: nextNoul, confidence: nextNoul } },
          usage: { total_input_tokens: 100 }
        })
      };
    }
  });

  const allowRes = await gate.evaluate({
    cfg: makeCfg({ threshold: 0.55 }),
    key: 'group:1',
    reason: 'replyCheck',
    st: makeState(),
    botNames: ['示例昵称A']
  });
  assert.equal(allowRes.allow, true);
  assert.equal(allowRes.why, 'decision-allow');

  nextNoul = 0.31;
  const blockRes = await gate.evaluate({
    cfg: makeCfg({ threshold: 0.55 }),
    key: 'group:1',
    reason: 'anyMessage',
    st: makeState(),
    botNames: ['示例昵称A']
  });
  assert.equal(blockRes.allow, false);
  assert.equal(blockRes.why, 'decision-block');

  const snap = gate.snapshot();
  assert.equal(snap.checked, 2);
  assert.equal(snap.allowed, 1);
  assert.equal(snap.blocked, 1);
  assert.equal(snap.totalInputTokens, 200);
});

await test('API 返回 HTTP 错误、异常 JSON 或超时时 fail-open 放行', async () => {
  const logs = [];
  const gateErr = createDecisionGate({
    log: (m) => logs.push(m),
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      text: async () => 'service unavailable'
    })
  });
  const rErr = await gateErr.evaluate({
    cfg: makeCfg(),
    key: 'group:1',
    reason: 'anyMessage',
    st: makeState()
  });
  assert.equal(rErr.allow, true);
  assert.equal(rErr.why, 'api-error');
  assert.equal(gateErr.snapshot().errors, 1);

  const gateBadJson = createDecisionGate({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ answers: {} })
    })
  });
  const rBad = await gateBadJson.evaluate({
    cfg: makeCfg(),
    key: 'group:1',
    reason: 'anyMessage',
    st: makeState()
  });
  assert.equal(rBad.allow, true);
  assert.equal(rBad.why, 'invalid-response');

  // proactiveCheck 为无新消息的主动探测：API 异常或格式无效时必须 fail-close 拦截，
  // 避免代理未连通时把静默会话放行给主模型空烧 token。
  const gateProactiveErr = createDecisionGate({
    log: (m) => logs.push(m),
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:7897'); }
  });
  const rProErr = await gateProactiveErr.evaluate({
    cfg: makeCfg(),
    key: 'private:9100000013',
    reason: 'proactiveCheck',
    st: makeState()
  });
  assert.equal(rProErr.allow, false);
  assert.equal(rProErr.why, 'api-error-blocked');
  assert.equal(gateProactiveErr.snapshot().errors, 1);
  assert.equal(gateProactiveErr.snapshot().blocked, 1);
  assert.equal(gateProactiveErr.snapshot().allowed, 0);

  const gateProactiveBad = createDecisionGate({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ answers: {} })
    })
  });
  const rProBad = await gateProactiveBad.evaluate({
    cfg: makeCfg(),
    key: 'private:9100000013',
    reason: 'proactiveCheck',
    st: makeState()
  });
  assert.equal(rProBad.allow, false);
  assert.equal(rProBad.why, 'invalid-response-blocked');
  assert.equal(gateProactiveBad.snapshot().blocked, 1);

  await assert.rejects(
    () =>
      callDecisionsApi({
        apiKey: 'k',
        input: 'hi',
        instructions: 'q',
        timeoutMs: 30,
        fetchImpl: (_url, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')));
          })
      }),
    /超时|aborted/
  );
});

await test('按群 overrides 覆盖 threshold / customInstructions / enabled', async () => {
  let lastPayload = null;
  const gate = createDecisionGate({
    fetchImpl: async (_url, { body }) => {
      lastPayload = JSON.parse(body);
      return {
        ok: true,
        json: async () => ({
          answers: { should_reply: { noul: 0.25, confidence: 0.8 } },
          usage: { total_input_tokens: 80 }
        })
      };
    }
  });

  const cfg = makeCfg({
    threshold: 0.55,
    overrides: {
      'group:1000000007': { threshold: 0.18, customInstructions: 'Be extra proactive here.' },
      'group:999': { enabled: false }
    }
  });

  const schemaRes = validateConfig(cfg);
  assert.equal(schemaRes.errors.length, 0);
  assert.equal(schemaRes.unknown.length, 0);

  // 普通群沿用全局阈值 0.55：0.25 被拦截
  const normal = await gate.evaluate({ cfg, key: 'group:1', reason: 'anyMessage', st: makeState() });
  assert.equal(normal.allow, false);
  assert.equal(normal.threshold, 0.55);

  // 1000000007 使用覆盖阈值 0.18 + 专属提示词：0.25 放行
  const active = await gate.evaluate({ cfg, key: 'group:1000000007', reason: 'anyMessage', st: makeState() });
  assert.equal(active.allow, true);
  assert.equal(active.threshold, 0.18);
  assert.match(lastPayload.questions.should_reply.instructions, /Be extra proactive here\./);

  // 999 单独关闭 decisionGate：直接放行不调 API
  const bypassed = await gate.evaluate({ cfg, key: 'group:999', reason: 'anyMessage', st: makeState() });
  assert.equal(bypassed.allow, true);
  assert.equal(bypassed.checked, false);
  assert.equal(bypassed.why, 'decision-gate-disabled-for-key');

  // snapshot 暴露按原因/按会话分桶与近期 noul 样本
  const snap = gate.snapshot();
  assert.equal(snap.checked, 2);
  assert.equal(snap.allowed, 1);
  assert.equal(snap.blocked, 1);
  assert.equal(snap.byReason.anyMessage.allow, 1);
  assert.equal(snap.byReason.anyMessage.block, 1);
  assert.equal(snap.byKey['group:1000000007'].allow, 1);
  assert.equal(snap.recentSamples.length, 2);
  assert.equal(snap.recentSamples[1].noul, 0.25);
});

await test('拍一拍别人与同名机器人区分：显式标注拍了别人(非机器人)与 WakeReason 说明', async () => {
  const input = buildDecisionInput({
    key: 'group:100002004',
    reason: 'poke',
    botNames: ['大肥鱼装AI', '大肥鱼'],
    st: {
      recentMessages: [],
      unread: [
        {
          seq: 10,
          sender: '示例群友C',
          userId: '9100000003',
          text: '[拍一拍] 示例群友C 戳了戳 小龙娘',
          isSelf: false,
          addressedElsewhere: true,
          poke: { targetId: '9100000015', targetName: '小龙娘', targetIsSelf: false }
        },
        {
          seq: 11,
          sender: '示例发言者甲',
          userId: '9200000016',
          text: '戳她也没图啊，人家正限流呢',
          isSelf: false
        },
        {
          seq: 12,
          sender: '(ᗜ ˰ ᗜ)',
          userId: '9200000012',
          text: '[拍一拍] (ᗜ ˰ ᗜ) 戳了戳 示例发言者甲',
          isSelf: false,
          addressedElsewhere: true,
          poke: { targetId: '9200000016', targetName: '示例发言者甲', targetIsSelf: false }
        },
        {
          seq: 13,
          sender: '(ᗜ ˰ ᗜ)',
          userId: '9200000012',
          text: '[拍一拍] (ᗜ ˰ ᗜ) 捏了捏 你',
          isSelf: false,
          addressedElsewhere: false,
          poke: { targetId: '1000000001', targetName: '你', targetIsSelf: true }
        }
      ]
    }
  });
  assert.match(input, /WakeReason: poke \(another member poked someone else, NOT the bot\)/);
  assert.match(input, /拍了别人\(小龙娘 QQ=9100000015，非机器人\)/);
  assert.match(input, /拍了别人\(示例发言者甲 QQ=9200000016，非机器人\)/);
  assert.match(input, /拍了机器人/);
  assert.doesNotMatch(input, /拍了别人[^]]*在叫别人/);

  let seenInstructions = '';
  const gate = createDecisionGate({
    fetchImpl: async (_url, init) => {
      seenInstructions = JSON.parse(init.body).questions.should_reply.instructions;
      return {
        ok: true,
        json: async () => ({
          answers: { should_reply: { noul: 0.08, confidence: 0.9 } },
          usage: { total_input_tokens: 60 }
        })
      };
    }
  });
  const res = await gate.evaluate({
    cfg: makeCfg({ threshold: 0.25 }),
    key: 'group:100002004',
    reason: 'poke',
    st: makeState(),
    botNames: ['大肥鱼装AI', '大肥鱼']
  });
  assert.equal(res.allow, false);
  assert.match(seenInstructions, /WakeReason is poke/);
  assert.match(seenInstructions, /similar names/);
  assert.match(seenInstructions, /already replied/);
});

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
