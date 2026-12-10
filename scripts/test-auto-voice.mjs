import assert from 'node:assert/strict';
import { createAutoVoicePlanner } from '../src/auto-voice.js';

// 台词取自用户报告重音偏移的 QQ 语音。上下文和模型响应为测试夹具。
const line = '帅得这么理直气壮，行吧';
const modelVoice = { instruction: '带点调侃，句尾放轻。', emphasis: ['这么'], speed: 1.05 };
const key = 'group:1';

function fixture({ result = modelVoice, fail = false } = {}) {
  const calls = [];
  const history = [
    { text: '更早的对话' },
    { text: '第一句' },
    { text: '机器人说的话', isSelf: true },
    { text: '先前的客气话', plain: '看上去挺帅的' },
    { text: '带敏感字段的上下文 mock-token' }
  ];
  const plan = createAutoVoicePlanner({
    getRecentMessages: (room) => {
      assert.equal(room, key);
      return history;
    },
    getModelConfig: () => ({ gatewayUrl: 'http://127.0.0.1:8790/v1', model: 'fixture-model' }),
    redact: (text) => text.replaceAll('mock-token', '***'),
    createSummarizerFn: (opts) => async (prompt, meta) => {
      calls.push({ opts, prompt: JSON.parse(prompt), meta });
      if (fail) throw new Error('fixture timeout');
      return typeof result === 'string' ? result : JSON.stringify(result);
    }
  });
  return { plan, calls };
}

let pass = 0;
let fail = 0;
async function check(name, run) {
  try {
    await run();
    pass++;
    console.log(`PASS ${name}`);
  } catch (error) {
    fail++;
    console.log(`FAIL ${name}：${error.message}`);
  }
}

await check('命中后根据台词和同会话上下文生成语气和重读词', async () => {
  const { plan, calls } = fixture();
  assert.deepEqual(await plan({ key, text: line, quoted: { text: '你说我帅？' } }), modelVoice);
  assert.equal(calls.length, 1);
  const [{ opts, prompt, meta }] = calls;
  assert.equal(opts.model, 'fixture-model');
  assert.equal(opts.timeoutMs, 10000);
  assert.deepEqual(meta, { key });
  assert.equal(prompt.line, line);
  assert.equal(prompt.replyTo, '你说我帅？');
  assert.deepEqual(prompt.context, [
    { speaker: '对方', text: '第一句' },
    { speaker: '机器人', text: '机器人说的话' },
    { speaker: '对方', text: '看上去挺帅的' },
    { speaker: '对方', text: '带敏感字段的上下文 ***' }
  ]);
});

await check('已经确定的读法直接使用，允许明确选择不重读', async () => {
  const { plan, calls } = fixture();
  const voice = { ...modelVoice, emphasis: [] };
  assert.deepEqual(await plan({ key, text: line, voice }), voice);
  assert.equal(calls.length, 0);
});

await check('只补齐缺项并保留调用方给出的语气和语速', async () => {
  const { plan, calls } = fixture();
  const voice = { instruction: '笑着说。', speed: 0.95 };
  assert.deepEqual(await plan({ key, text: line, voice }), { ...voice, emphasis: ['这么'] });
  assert.deepEqual(calls[0].prompt.voice, voice);
});

await check('接受没有特别重音的有效模型读法', async () => {
  const { plan } = fixture({ result: { ...modelVoice, emphasis: [] } });
  assert.deepEqual(await plan({ key, text: line }), { ...modelVoice, emphasis: [] });
});

await check('拒绝台词里不存在、重复或相互重叠的重读词', async () => {
  const missing = fixture({ result: { ...modelVoice, emphasis: ['这么帅'] } });
  const ambiguous = fixture({ result: { ...modelVoice, emphasis: ['真好'] } });
  const overlap = fixture({ result: { ...modelVoice, emphasis: ['理直气壮', '理直'] } });
  assert.equal(await missing.plan({ key, text: line }), null);
  assert.equal(await ambiguous.plan({ key, text: '真好，真好。' }), null);
  assert.equal(await overlap.plan({ key, text: line }), null);
});

await check('缺少读法字段、格式错误和网关超时都返回失败', async () => {
  const incomplete = fixture({ result: { instruction: '轻声说。' } });
  const malformed = fixture({ result: '这句可以调侃地说。' });
  const timedOut = fixture({ fail: true });
  assert.equal(await incomplete.plan({ key, text: line }), null);
  assert.equal(await malformed.plan({ key, text: line }), null);
  assert.equal(await timedOut.plan({ key, text: line }), null);
});

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
