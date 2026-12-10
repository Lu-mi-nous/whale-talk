// 回归测试：超分目标解析（引用图说超分时，目标必须是被引用的那条）。
//
// 事故（2026-10-30 group:100002015）：用户先发了一张动图（seq=351），
// 1.5 秒后又引用另一张静态图（messageId=694026089）说「@大肥鱼 超分」。
// 唤醒提示在 352 到达前已生成，模型把最近图片 351 当目标，回「动图超不了」。
// 修复后由 latestUpscaleQuoteTarget 按最新一条超分请求的 replyToMessageId 校正。
import {
  extractReplyToMessageId,
  extractQuotedMessageIdFromText,
  latestUpscaleQuoteTarget,
  UPSCALE_REQUEST_RE
} from '../src/pipeline/upscale-target.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

console.log('── 1. 从消息段提取引用目标 ──');
{
  check('普通 reply 段取到 id', extractReplyToMessageId([
    { type: 'text', data: { text: '看这个' } },
    { type: 'reply', data: { id: '-1008875952' } },
    { type: 'image', data: { url: 'u' } }
  ]) === '-1008875952');
  check('数字 id 转字符串', extractReplyToMessageId([{ type: 'reply', data: { id: 694026089 } }]) === '694026089');
  check('没有 reply 段返回 null', extractReplyToMessageId([{ type: 'text', data: { text: 'hi' } }]) === null);
  check('空 id 返回 null', extractReplyToMessageId([{ type: 'reply', data: { id: '' } }]) === null);
  check('空数组/undefined 不抛', extractReplyToMessageId([]) === null && extractReplyToMessageId(undefined) === null);
}

console.log('\n── 2. 从引用提示文案兜底 ──');
{
  const hint = '[引用 群友D：[图片]]（被引用的这条消息含 1 个图片/表情。要查看请调用 mcp__snowluma__qq_get_message_images，参数 key="group:100002015", messageId="694026089"；群友要超分/放大它时用 qq_upscale_image，messageId 传同一个值）@大肥鱼 超分';
  check('从引用文案取到 messageId', extractQuotedMessageIdFromText(hint) === '694026089');
  check('普通聊天里的 messageId= 不认', extractQuotedMessageIdFromText('messageId="123" 你好') === '');
  check('负数 id 也能取', extractQuotedMessageIdFromText('[引用 A：[图片]] messageId="-123"') === '-123');
  check('无 id 返回空串', extractQuotedMessageIdFromText('[引用 A：[图片]]') === '');
}

console.log('\n── 3. 最新一条超分请求（事故回放） ──');
{
  const now = 1793347445000;
  const recent = [
    { seq: 350, messageId: '1412071603', sender: '群友D', text: '超分的图呢', plain: '超分的图呢', isSelf: false, time: now - 50000 },
    { seq: 351, messageId: '857052180', sender: '群友D', text: '[图片]', plain: '[图片]', isSelf: false, media: [{ kind: 'image' }], time: now - 27000 },
    {
      seq: 352,
      messageId: '-1008875952',
      sender: '群友D',
      text: '[引用 群友D：[图片]]（被引用的这条消息含 1 个图片/表情。要查看请调用 mcp__snowluma__qq_get_message_images，参数 key="group:100002015", messageId="694026089"）@大肥鱼 超分',
      plain: '@大肥鱼 超分',
      replyToMessageId: '694026089',
      atSelf: true,
      isSelf: false,
      time: now - 1500
    }
  ];
  const hit = latestUpscaleQuoteTarget(recent, { now });
  check('事故回放：目标是被引用的 694026089，不是 351', hit?.targetMessageId === '694026089', JSON.stringify(hit));
  check('记录请求消息 id', hit?.requestMessageId === '-1008875952');
  check('请求消息可回查', hit?.request?.seq === 352);
}

console.log('\n── 4. 历史消息没有 replyToMessageId 时从文本兜底 ──');
{
  const now = Date.now();
  const hit = latestUpscaleQuoteTarget([
    { seq: 351, text: '[图片]', plain: '[图片]', isSelf: false, time: now - 3000 },
    {
      seq: 352,
      messageId: '-1008875952',
      text: '[引用 A：[图片]]（被引用的这条消息含 1 个图片/表情。要查看请调用 mcp__snowluma__qq_get_message_images，参数 key="group:1", messageId="694026089"）@大肥鱼 超分',
      plain: '@大肥鱼 超分',
      isSelf: false,
      time: now - 1000
    }
  ], { now });
  check('从旧消息文本兜底得到目标', hit?.targetMessageId === '694026089');
}

console.log('\n── 5. 不该校正的情况 ──');
{
  const now = Date.now();
  const base = { seq: 1, messageId: 'm', isSelf: false, time: now };
  check('最新一条是普通聊天 → 不回溯旧超分请求', latestUpscaleQuoteTarget([
    { ...base, seq: 1, text: '引用图超分', plain: '超分', replyToMessageId: 'old', time: now - 5000 },
    { ...base, seq: 2, text: '吃了吗', plain: '吃了吗', time: now }
  ], { now }) === null);
  check('引用但不是超分请求 → 不校正', latestUpscaleQuoteTarget([
    { ...base, text: '这个是谁', plain: '这个是谁', replyToMessageId: 'img1' }
  ], { now }) === null);
  check('超分请求但没引用 → 不校正', latestUpscaleQuoteTarget([
    { ...base, text: '超分', plain: '超分' }
  ], { now }) === null);
  check('超过 5 分钟窗口 → 不校正', latestUpscaleQuoteTarget([
    { ...base, text: '超分', plain: '超分', replyToMessageId: 'img1', time: now - 6 * 60 * 1000 }
  ], { now }) === null);
  check('拍一拍不是实质消息，继续往前找', latestUpscaleQuoteTarget([
    { ...base, seq: 1, text: '超分', plain: '超分', replyToMessageId: 'img1', time: now - 4000 },
    { ...base, seq: 2, kind: 'poke', text: '[拍一拍] A 戳了戳 你', plain: '[拍一拍] A 戳了戳 你', time: now - 1000 }
  ], { now })?.targetMessageId === 'img1');
  check('机器人自己的消息不算请求', latestUpscaleQuoteTarget([
    { ...base, text: '超分', plain: '超分', replyToMessageId: 'img1', isSelf: true }
  ], { now }) === null);
  check('空数组不抛', latestUpscaleQuoteTarget([], { now }) === null);
  check('undefined 不抛', latestUpscaleQuoteTarget(undefined, { now }) === null);
}

console.log('\n── 6. 关键词边界 ──');
{
  check('超分命中', UPSCALE_REQUEST_RE.test('帮我超分'));
  check('放大命中', UPSCALE_REQUEST_RE.test('放大一下'));
  check('高清命中', UPSCALE_REQUEST_RE.test('来个高清'));
  check('分辨率命中', UPSCALE_REQUEST_RE.test('分辨率太低'));
  check('普通“图好大”不命中', !UPSCALE_REQUEST_RE.test('这图好大'));
  check('“放大学校”误伤风险可接受（仍属放大语义）', UPSCALE_REQUEST_RE.test('放大学校'));
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
