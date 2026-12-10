// 合并转发消息能力自检脚本：
// 1. sanitizeForwardId 清洗规则
// 2. extractForwardIds 从 OneBot 消息段提取 forward id
// 3. formatForwardResponse / nodeText 格式化合并转发内容（含截断）
// 4. 配置里 getForwardMsg 默认开启
// 5. 若桥接运行中，校验 /api/socialV2/forward-message 的安全拒绝逻辑
// 运行：node scripts/test-forward.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sanitizeForwardId,
  extractForwardIds,
  formatForwardResponse,
  forwardMediaPage,
  forwardToolText,
  quotedForwardIdsOf,
  nodeText
} from '../src/forward.js';
import { createForwardReadModel } from '../src/console/read-model/forward.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`✅ ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    failed += 1;
    console.error(`❌ ${name}${extra ? ' — ' + extra : ''}`);
  }
}

// 1. sanitizeForwardId
check('sanitizeForwardId 接受普通 id', sanitizeForwardId('abc_123-456') === 'abc_123-456');
check('sanitizeForwardId 接受常见符号', sanitizeForwardId('a/b:c=d+e@f.g') === 'a/b:c=d+e@f.g');
check('sanitizeForwardId 拒绝空白/控制字符', sanitizeForwardId('abc def') === '' && sanitizeForwardId('a\tb') === '');
check('sanitizeForwardId 拒绝超长 id', sanitizeForwardId('x'.repeat(300)) === '');
check('sanitizeForwardId 拒绝空值', sanitizeForwardId('') === '' && sanitizeForwardId(null) === '');

// 2. extractForwardIds
const segments = [
  { type: 'text', data: { text: '看这个' } },
  { type: 'forward', data: { id: 'fwd_001' } },
  { type: 'forward', data: { res_id: 'fwd_002' } },
  { type: 'forward', data: { id: 'fwd_001' } },
  { type: 'forward', data: { id: 'bad id' } }
];
const ids = extractForwardIds(segments);
check('extractForwardIds 提取并去重', JSON.stringify(ids) === JSON.stringify(['fwd_001', 'fwd_002']), JSON.stringify(ids));
check('extractForwardIds 忽略非法 id', !ids.includes('bad id'));
check('extractForwardIds 非数组返回空', JSON.stringify(extractForwardIds(null)) === '[]');

// 3. formatForwardResponse / nodeText
const data = {
  messages: [
    { sender: { nickname: '示例昵称A', user_id: 10001 }, time: 1700000000, message: [{ type: 'text', data: { text: '第一句' } }, { type: 'image', data: { url: 'https://example.com/a.jpg' } }, { type: 'forward', data: { id: 'nested_001' } }] },
    { sender: '李四', time: 1700000001, message: '第二句' },
    { sender: { card: '王五', user_id: 10003 }, time: 1700000002, content: [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text: ' 你好' } }] }
  ]
};
const fmt = formatForwardResponse(data);
check('formatForwardResponse.total=3', fmt.total === 3 && fmt.messages.length === 3);
check('formatForwardResponse 提取 sender/text', fmt.messages[0].sender === '示例昵称A' && fmt.messages[0].text === '第一句[图片][转发]');
check('formatForwardResponse 兼容字符串 message', fmt.messages[1].sender === '李四' && fmt.messages[1].text === '第二句');
check('nodeText 兼容 content 数组', nodeText(data.messages[2]) === '@10001 你好');
check('formatForwardResponse 暴露图片 media', fmt.messages[0].media.length === 1 && fmt.messages[0].media[0].url === 'https://example.com/a.jpg');
check('formatForwardResponse 暴露嵌套 forward id', JSON.stringify(fmt.messages[0].nestedForwardIds) === JSON.stringify(['nested_001']));
check('formatForwardResponse 暴露 messageId/messageSeq', fmt.messages[1].messageId === null && fmt.messages[1].messageSeq === null);

const truncated = formatForwardResponse(data, { maxMessages: 2, maxCharsPerMessage: 1 });
check('formatForwardResponse 截断 total/truncated', truncated.total === 3 && truncated.truncated === true && truncated.messages.length === 2);
check('formatForwardResponse 单条截断', truncated.messages[0].text.length <= 1);
check('formatForwardResponse textTruncated 标记', truncated.textTruncated === true);

const empty = formatForwardResponse({ messages: [] });
check('formatForwardResponse 空 messages', empty.total === 0 && empty.truncated === false && empty.messages.length === 0);

const senderFallback = formatForwardResponse({ messages: [{ sender: { nickname: '', card: '王五', user_id: 10003 }, message: 'x' }] });
check('sender 空 nickname 回退到 card', senderFallback.messages[0].sender === '王五');

const nodeData = { messages: [{ type: 'node', data: { name: '示例昵称A', uin: '10001', time: 1700000000, content: [{ type: 'text', data: { text: '你好' } }] } }] };
const fmtNode = formatForwardResponse(nodeData);
check('formatForwardResponse 兼容标准 node.data 结构', fmtNode.messages[0].sender === '示例昵称A' && fmtNode.messages[0].text === '你好' && fmtNode.messages[0].userId === '10001' && fmtNode.messages[0].time === 1700000000);

check('nodeText 清洗 CQ 字符串', nodeText({ message: '[CQ:image,file=x]' }) === '[媒体]');
const singleSegment = formatForwardResponse({ messages: [
  { content: { type: 'forward', data: { id: 'single' } } },
  { content: { content: [{ type: 'image', data: { file: 'wrapped.jpg' } }] } }
] });
check('单个消息段与包装过的消息段能取出嵌套 id 及图片',
  singleSegment.messages[0].nestedForwardIds[0] === 'single' && singleSegment.messages[1].media[0]?.file === 'wrapped.jpg');

// 横跨两页的原图，嵌套预览中的同图不能挤掉后面的图。
const mediaEntries = Array.from({ length: 8 }, (_, i) => ({ kind: "image", file: "photo-" + (i + 1) + ".jpg" }));
const forwarded = { messages: [{ media: mediaEntries.slice(0, 7) }], nestedPreviews: [{ messages: [{ media: [mediaEntries[0], mediaEntries[7]] }] }] };
const first = forwardMediaPage(forwarded);
const rest = forwardMediaPage(forwarded, first.nextMediaOffset);
check("转发首批返回 5 项，并给出总数与续读位置", first.page.length === 5 && first.total === 8 && first.nextMediaOffset === 5);
check("续读返回剩下 3 项，保持顺序且无重复", rest.nextMediaOffset === null && [...first.page, ...rest.page].every((m, i) => m === mediaEntries[i]) && rest.page.length === 3);
check("无媒体和超范围的偏移都没有下一页", forwardMediaPage({}).nextMediaOffset === null && forwardMediaPage(forwarded, 9).nextMediaOffset === null);
// 结构来自本机 SnowLuma 的 get_forward_msg 响应。发言者、正文与资源 ID 用测试数据替代。
{
  const text = (value) => ({ type: 'text', data: { text: value } });
  const ref = (id) => ({ type: 'forward', data: { id } });
  const image = (file) => ({ type: 'image', data: { file } });
  const row = (...message) => ({ sender: { nickname: '测试群友', user_id: 12345 }, time: 1700000000, message });
  const records = new Map([
    ['outer', [row(text('外层'), image('first.jpg'), ref('child'), ref('failed')), row(ref('child'))]],
    ['child', [row(text('内层'), ref('grandchild')), row(text('第二条')), ...Array.from({ length: 4 }, (_, i) => row(text('后续内层内容'), image('child-' + i + '.jpg')))]],
    ['grandchild', [row(text('第二层'), ref('outer'), ref('great-grandchild'), image('grandchild.jpg'))]],
    ['great-grandchild', [row(text('第三层正文'), ref('deferred'), image('deep.jpg'))]],
    ['deferred', [row(text('深层续读正文'))]]
  ]);
  const calls = [];
  const seen = new Map([['group:1', new Set(['outer', 'long'])]]);
  const longText = '长'.repeat(480);
  const long = Array.from({ length: 66 }, (_, index) => row(text('消息' + index + longText)));
  records.set('long', long);
  const read = createForwardReadModel({
    bot: {
      async raw(action, { id }) {
        calls.push([action, id]);
        if (!records.has(id)) throw new Error('mock upstream unavailable');
        return { messages: records.get(id) };
      }
    },
    live: { currentMode: 'whale' },
    formatForwardResponse,
    getSocialV2State: () => ({}),
    modeAllowed: () => true,
    seenForwardIds: seen
  });
  const auth = {
    key: 'group:1', agentToken: 'fake-token', agentTokenOk: () => true, toolEnabled: (name) => name === 'getForwardMsg'
  };
  const expanded = await read.forwardMessage({ ...auth, id: 'outer' });
  const child = expanded.nestedPreviews?.find((item) => item.id === 'child');
  const deep = expanded.nestedPreviews?.find((item) => item.id === 'great-grandchild');
  check('多层转发返回三层正文，内层六条均可读', child?.messages?.length === 6 && deep?.messages?.[0]?.text.includes('第三层正文'));
  check('重复引用和回环只向 OneBot 读取一次', calls.filter(([, id]) => id === 'child').length === 1
    && calls.filter(([, id]) => id === 'outer').length === 1);
  check('单个子转发读取失败时保留其他分支', expanded.nestedPreviews?.some((item) => item.id === 'failed' && item.error)
    && !!deep);
  const page1 = forwardMediaPage(expanded);
  const page2 = forwardMediaPage(expanded, page1.nextMediaOffset);
  check('不同层级的图片都能按页获取，最后一张属于深层转发', page1.total === 7 && page1.nextMediaOffset === 5
    && page2.page.at(-1)?.file === 'deep.jpg' && page2.sources?.at(-1)?.id === 'great-grandchild');
  const callCount = calls.length;
  const denied = await read.forwardMessage({ ...auth, key: 'group:2', id: 'deferred' });
  check('其他会话不可读取嵌套转发 id', denied.status === 404 && calls.length === callCount);
  check('自动展开达到深度限制后，可以用本会话的子转发 id 续读',
    (await read.forwardMessage({ ...auth, id: 'deferred' })).messages?.[0]?.text === '深层续读正文');
  const toolText = forwardToolText(expanded);
  const toolData = JSON.parse(toolText);
  check('模型可见父子关系、续读标记及媒体数量',
    toolData.hasUnexpandedNested === true && toolData.messages[0].mediaCount === 1
    && toolData.messages[0].nestedForwardIds[0] === 'child'
    && toolData.nestedPreviews.find((item) => item.id === 'great-grandchild').depth === 3);
  check('模型正文省略下载地址和媒体文件标识', !toolText.includes('deep.jpg'));
  const collected = [];
  let withinBudget = true;
  let offset = 0;
  let pageCount = 0;
  do {
    pageCount += 1;
    const page = await read.forwardMessage({ ...auth, id: 'long', messageOffset: offset });
    collected.push(...(page.messages ?? []).map((m) => m.index));
    withinBudget &&= forwardToolText(page).length < 12000;
    offset = page.nextMessageOffset ?? null;
  } while (offset !== null && pageCount < long.length);
  check('长转发可逐页读到第 66 条，顺序正确且无重复',
    collected.length === 66 && collected.every((value, i) => value === i + 1));
  check('长转发正文各页不触发 MCP 的 12000 字符裁剪', withinBudget && pageCount > 1);
  check('超范围正文续读返回明确错误',
    (await read.forwardMessage({ ...auth, id: 'long', messageOffset: long.length })).status === 400);

  const broadIds = Array.from({ length: 7 }, (_, index) => 'branch-' + index);
  records.set('wide', broadIds.map((id) => row(ref(id))));
  for (const id of broadIds) records.set(id, [row(text('可续读的分支'))]);
  seen.get(auth.key).add('wide');
  const startCall = calls.length;
  const wide = await read.forwardMessage({ ...auth, id: 'wide' });
  check('分支多时仅预取五份，同时保留其它分支的续读入口',
    calls.length - startCall === 6 && wide.nestedPreviews.length === 5
    && JSON.parse(forwardToolText(wide)).hasUnexpandedNested === true
    && (await read.forwardMessage({ ...auth, id: 'branch-6' })).messages[0].text === '可续读的分支');
}

const source = { messageId: "-88", forwardIds: ["in-quote"] };
check("旧消息从当前会话引用目标补足转发 id", quotedForwardIdsOf({ replyToMessageId: "-88" }, [source])[0] === "in-quote");
check("已有引用转发字段优先，不从纯文本估算转发 id", quotedForwardIdsOf({ quotedForwardIds: ["in-current"] }, [source])[0] === "in-current"
  && quotedForwardIdsOf({ replyToMessageId: "-89", text: "[转发消息 id=in-quote]" }, [source]).length === 0);

// 4. 配置默认开关
try {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  check('config.socialV2.tools.getForwardMsg 默认开启', config.socialV2?.tools?.getForwardMsg !== false);
  check('config.socialV2.tools.sendPoke 默认开启', config.socialV2?.tools?.sendPoke !== false);
  check('config.socialV2.wake.recommendedPoke 默认开启', config.socialV2?.wake?.recommendedPoke !== false);
} catch (error) {
  check('config.json 可读', false, error?.message);
}

// 5. 桥接端点安全拒绝（可选，桥接运行且状态存在时）
const consoleTokenFile = path.join(ROOT, 'state', 'console-token');
const socialV2File = path.join(ROOT, 'state', 'social-v2.json');
if (fs.existsSync(consoleTokenFile) && fs.existsSync(socialV2File)) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    const social = JSON.parse(fs.readFileSync(socialV2File, 'utf8'));
    const conv = social?.conversations ? Object.entries(social.conversations)[0] : null;
    const consoleToken = fs.readFileSync(consoleTokenFile, 'utf8').trim();
    if (conv) {
      const [key, st] = conv;
      const agentToken = st?.agentToken;
      const urlBase = `http://127.0.0.1:${config.consolePort || 3100}/api/socialV2/forward-message`;
      const authHeaders = { 'x-console-token': consoleToken };
      if (agentToken) {
        // 未带 agent token 应被拒绝（whale）
        const resNoToken = await fetch(`${urlBase}?key=${encodeURIComponent(key)}&id=abc`, { headers: authHeaders, signal: AbortSignal.timeout(5000) });
        const bodyNoToken = await resNoToken.json().catch(() => ({}));
        check('桥接端点：无 agent token 被拒绝', resNoToken.status === 403 && /agent token/.test(bodyNoToken.error || ''), `HTTP ${resNoToken.status} ${bodyNoToken.error || ''}`);
        // 携带 token 但 id 不在当前会话可见范围，应被拒绝
        const resUnknown = await fetch(`${urlBase}?key=${encodeURIComponent(key)}&id=not_seen_in_session`, {
          headers: { ...authHeaders, 'x-agent-token': agentToken },
          signal: AbortSignal.timeout(5000)
        });
        const bodyUnknown = await resUnknown.json().catch(() => ({}));
        check('桥接端点：未见过的 forward id 被拒绝', resUnknown.status === 404 && /不在当前会话可见范围/.test(bodyUnknown.error || ''), `HTTP ${resUnknown.status} ${bodyUnknown.error || ''}`);
      } else {
        console.log('⚠️ 跳过桥接端点检查：没有可用 agentToken');
      }
    }
  } catch (error) {
    console.log(`⚠️ 桥接端点检查跳过：${error?.message ?? error}`);
  }
} else {
  console.log('⚠️ 跳过桥接端点检查：缺少 state/console-token 或 state/social-v2.json');
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exitCode = failed > 0 ? 1 : 0;
