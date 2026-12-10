// 一次性回归：验证「群友点单」检测逻辑（不写状态、不联网）
// 直接调用真实导出的点单策略。
import { createContentRequestPolicy } from '../src/pipeline/content-request.js';
const f = createContentRequestPolicy({ getBotNames: () => ['dsh'] });

const atSelf = { atSelf: true, mentions: ['999'] };
const atOther = { mentions: ['123'], addressedElsewhere: true };
const quoteSelf = { quoteTargetIsSelf: true, replyToUserId: '999' };
const none = {};

const cases = [
  // 应命中的点单
  ['帮我写个文案', atSelf, true],
  ['写一首关于猫的诗', atSelf, true],
  ['来个周报模板', atSelf, true],
  ['帮我总结一下今天的聊天', atSelf, true],
  ['你能帮我生成一个正则吗', atSelf, true],
  ['帮我写个文案', quoteSelf, true],
  ['DSH，帮我改改这段', none, true],
  ['写个 python 脚本', none, true, 'private:123'],
  ['@dsh 帮我翻译「hello」', atSelf, true],
  ['帮我翻译一下这首歌的歌词', atSelf, true],
  ['帮我写个翻唱介绍文案', atSelf, true],
  ['来一首关于猫的诗', atSelf, true],
  ['帮我整理一下歌单', atSelf, true],
  // 点歌 / 翻唱请求豁免（不走点单拒绝掷骰）
  ['@大肥鱼 翻唱整首的言の針', atSelf, false],
  ['@大肥鱼 翻唱ただ声一つ，要完整的', atSelf, false],
  ['原调翻唱 BV1i2h96bEwj 73 24', atSelf, false],
  ['帮我翻唱一下雨爱', atSelf, false],
  ['用你的音色唱一下夜曲', atSelf, false],
  ['给我唱一首雨爱', atSelf, false],
  ['帮我点一首晴天', atSelf, false],
  ['点歌 晴天', atSelf, false],
  ['来一首稻香', atSelf, false],
  ['帮我放首歌', atSelf, false],
  ['播一首青花瓷', atSelf, false],
  ['取歌 晴天', atSelf, false],
  ['下载歌曲 晴天', atSelf, false],
  ['帮我找一下晴天这首歌', atSelf, false],
  // 不该命中的
  ['@张三 帮我写个文案', atOther, false],
  ['@张三 帮我写个文案', { ...quoteSelf, ...atOther }, false],
  ['你能帮我写个脚本吗？', none, false],
  ['帮我改改这段', none, false],
  ['他说「你能帮我写个脚本吗」', none, false],
  ['@dsh 他说「你能帮我写个脚本吗」', atSelf, false],
  ['他说「你能帮我写个脚本吗」', none, false, 'private:123'],
  ['昨天 dsh 帮我写个文案', none, false],
  ['dsh朋友，帮我写个文案', none, false],
  ['@dsh @张三 你能帮我写脚本吗', { ...atSelf, mentions: ['999', '123'] }, false],
  ['@全体 你能帮我写脚本吗', { mentions: ['all'] }, false],
  ['哈哈哈哈', atSelf, false],
  ['今天天气不错', atSelf, false],
  ['这个个别产品挺特别', atSelf, false],
  ['不用了谢谢', atSelf, false],
  ['别写了', atSelf, false],
  ['我想写代码', atSelf, false],
  ['@dsh 我想写代码', atSelf, false],
];

let pass = 0, fail = 0;
for (const [text, routing, want, key = 'group:100'] of cases) {
  const aimed = f.isAimedAtSelfV2(key, { plain: text, ...routing });
  const got = f.isContentRequestV2(text, aimed);
  const ok = got === want;
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  want=${String(want).padEnd(5)} got=${String(got).padEnd(5)} aimed=${String(aimed).padEnd(5)} | ${text}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
