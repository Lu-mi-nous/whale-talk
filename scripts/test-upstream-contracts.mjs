// R5-5（G4）：三大外部依赖（OneBot v11 / DSH 事件流 / Bilibili API）夹具契约测试。
//
// 夹具来源：
//   - test-fixtures/upstream-contracts.json（SnowLuma OneBot v11 / DSH 错误码 / B 站开放接口真实字段形态）
//   - test-fixtures/share-cards.json（SnowLuma messages.db 抽取的四种真实 QQ 分享卡片）
//   - test-fixtures/dsh-session-events.json（本机 DSH session*.jsonl.zstd 抽取的真实事件帧）
//
// 同时覆盖「必须放行」与「必须拦截」两类断言，且全程零网络访问、零源码文件读取。
import fs from 'node:fs';
import {
  segmentsToText,
  extractMediaFromSegments
} from '../src/pipeline/segments.js';
import {
  senderDisplayName,
  groupRoleOf
} from '../src/pipeline/message-format.js';
import { extractShareCards } from '../src/share-card.js';
import { extractForwardIds } from '../src/forward.js';
import { describeJoinRequest } from '../src/join-request.js';
import { createOneBotDelivery } from '../src/onebot-delivery.js';
import { isContextOverflowError, shouldRotateProactive } from '../src/context-recovery.js';
import { createEventHarness, sessionEvent } from './helpers/dsh-event-harness.mjs';
import { fetchVideoInfo, parseBiliId } from '../plugins/bili/lib/bili.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const contracts = JSON.parse(fs.readFileSync(new URL('../test-fixtures/upstream-contracts.json', import.meta.url), 'utf8'));
const shareCards = JSON.parse(fs.readFileSync(new URL('../test-fixtures/share-cards.json', import.meta.url), 'utf8'));
const dshEvents = JSON.parse(fs.readFileSync(new URL('../test-fixtures/dsh-session-events.json', import.meta.url), 'utf8'));

// ── 1. OneBot v11 入站事件与 HTTP 出站契约 ─────────────────────────────────
{
  const ev = contracts.onebot.groupMessage;
  check('OneBot 群消息解析群内角色与优先群名片',
    groupRoleOf(ev, 'group') === 'admin' && senderDisplayName(ev, 'group') === '示例群名片A');

  const parsedText = await segmentsToText(ev.message, {
    resolveAtName: async (qq) => (String(qq) === '92000001' ? '大肥鱼' : null),
    resolveReply: async (rid) => ({ sender: '前排群友', text: `原消息(${rid})` })
  });
  check('OneBot 负数 message_id 引用 + @ + 动画表情 + 合并转发段完整渲染',
    parsedText.includes('[引用 前排群友：原消息(-2147001100)]')
    && parsedText.includes('@大肥鱼')
    && parsedText.includes('[转发消息 id=7429988112233445566]'),
    parsedText);

  const media = extractMediaFromSegments(ev.message);
  const fwdIds = extractForwardIds(ev.message);
  check('OneBot subType=1 动画表情图片段提取与合并转发 ID 识别',
    media.length === 1 && media[0].kind === 'image' && media[0].subType === '1'
    && media[0].summary === '[动画表情]' && fwdIds.includes('7429988112233445566'));

  // 真实 QQ 分享卡片夹具（B站小程序 / 小红书图文 / 网易云音乐等）
  const cardSamples = Object.values(shareCards.cards || shareCards).filter((x) => x && typeof x === 'object');
  check('share-cards.json 真实夹具非空', cardSamples.length >= 3);
  const InviteDesc = describeJoinRequest({
    n: 1,
    requestType: contracts.onebot.groupInviteRequest.request_type,
    subType: contracts.onebot.groupInviteRequest.sub_type,
    groupId: contracts.onebot.groupInviteRequest.group_id,
    userId: contracts.onebot.groupInviteRequest.user_id,
    flag: contracts.onebot.groupInviteRequest.flag
  });
  check('OneBot 入群邀请事件转换为管理员可读审批摘要',
    InviteDesc.includes('920000008') && InviteDesc.includes('92000004'));

  // OneBot HTTP 返回契约：status='ok'+retcode=0 放行；retcode!=0 拦截；HTTP 426 给出端口错配提示
  let mockHttpMode = 'ok';
  const delivery = createOneBotDelivery({
    cfg: { snowluma: { httpUrl: 'http://127.0.0.1:3000' } },
    fetchImpl: async () => {
      if (mockHttpMode === 'ok') {
        return { ok: true, status: 200, json: async () => contracts.onebot.httpSendOk };
      }
      if (mockHttpMode === 'retcode') {
        return { ok: true, status: 200, json: async () => contracts.onebot.httpSendRetcodeFail };
      }
      return { ok: false, status: 426, json: async () => ({}) };
    }
  });
  const okRes = await delivery.onebotSend('group', 100002015, '契约放行');
  check('必须放行：OneBot HTTP retcode=0 返回负数 message_id', okRes?.message_id === -2147002233);

  mockHttpMode = 'retcode';
  let retcodeErr = '';
  try { await delivery.onebotSend('group', 100002015, '触发上游超时'); } catch (e) { retcodeErr = e.message; }
  check('必须拦截：OneBot HTTP 200 但 retcode!=0 必须显式抛错并透传 wording',
    retcodeErr.includes('富媒体上传超时'));

  mockHttpMode = 'ws426';
  let ws426Err = '';
  try { await delivery.onebotSend('group', 100002015, '端口配错'); } catch (e) { ws426Err = e.message; }
  check('必须拦截：OneBot HTTP 426 提示 WebSocket 端口配置错误',
    ws426Err.includes('HTTP 426') && ws426Err.includes('WebSocket'));
}

// ── 2. DSH 事件流与上下文超限契约 ──────────────────────────────────────────
{
  check('dsh-session-events.json 包含核心回合生命周期模板',
    !!dshEvents.events?.['turn/start']
    && !!dshEvents.events?.['assistant/message']
    && !!dshEvents.events?.['tool/call']
    && !!dshEvents.events?.['turn/end']);

  for (const errText of contracts.dsh.overflowErrors) {
    check(`必须拦截：识别真实上下文超限错误 "${errText.slice(0, 28)}…"`, isContextOverflowError(errText) === true);
  }
  for (const safeText of contracts.dsh.nonOverflowTexts) {
    check(`必须放行：不误判含 context 的正常文本 "${safeText.slice(0, 24)}…"`, isContextOverflowError(safeText) === false);
  }

  check('主动轮换阈值按 modelLimitTokens × rotateAtRatio 精确触发',
    shouldRotateProactive(740_000, { modelLimitTokens: 1_048_576, rotateAtRatio: 0.7 }) === true
    && shouldRotateProactive(500_000, { modelLimitTokens: 1_048_576, rotateAtRatio: 0.7 }) === false);

  // 用真实 session/event 包络与 dsh-session-events.json 原生 usage（9546 + 570368 = 579914）驱动事件泵
  const harness = createEventHarness({ mode: 'whale' });
  const sid = 'session-fixture';
  const startFrame = sessionEvent('turn/start', 10, {}, sid);
  const msgFrame = sessionEvent('assistant/message', 10, {}, sid);
  const rawUsage = msgFrame.payload.event.data.usage;
  const expectedContextTokens = Number(rawUsage.inputTokens) + Number(rawUsage.cacheReadTokens);
  await harness.handle(startFrame);
  await harness.handle(msgFrame);
  check('DSH assistant/message 真实夹具 usage（inputTokens + cacheReadTokens）被事件泵准确提取',
    expectedContextTokens === 579914 && harness.deps.sessionContextTokens.get(sid) === expectedContextTokens,
    String(harness.deps.sessionContextTokens.get(sid)));
}

// ── 3. Bilibili 开放接口契约（tname 为空回退、简介过短补拉标签、-412/HTML 风控显式报错）──
{
  check('parseBiliId 识别裸 BV 号与视频链接且拒绝非法输入',
    parseBiliId('BV1NxnJ6SE4G')?.bvid === 'BV1NxnJ6SE4G'
    && parseBiliId('https://www.bilibili.com/video/BV1NxnJ6SE4G/?spm_id_from=333')?.bvid === 'BV1NxnJ6SE4G'
    && parseBiliId('https://example.com/not-bili') === null);

  const origFetch = globalThis.fetch;
  try {
    // 3a. 正常 view（tname 空串走 tid=138 回退 + desc="-" 自动补拉 tags）
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/x/web-interface/view')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(contracts.bili.viewTidFallback) };
      }
      if (u.includes('/x/tag/archive/tags')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(contracts.bili.tagsResponse) };
      }
      throw new Error(`unexpected url: ${u}`);
    };
    const info = await fetchVideoInfo('BV1NxnJ6SE4G');
    check('必须放行：B 站 tname 为空时按 tid 回退「搞笑」且简介过短时自动补齐 tags/分P标题',
      info.bvid === 'BV1NxnJ6SE4G'
      && info.category === '搞笑'
      && info.tags.includes('鸣潮')
      && info.pageTitles.includes('P1 名场面集锦'));

    // 3b. code=-412 风控 JSON 必须显式报错
    globalThis.fetch = async () => ({
      ok: true,
      status: 412,
      text: async () => JSON.stringify(contracts.bili.riskControl412)
    });
    let err412 = '';
    try { await fetchVideoInfo('BV1NxnJ6SE4G'); } catch (e) { err412 = e.message; }
    check('必须拦截：B 站 code=-412 风控返回可读错误码而非静默空数据',
      err412.includes('code=-412'));

    // 3c. HTML 风控页必须显式指出非 JSON（不抛裸 SyntaxError）
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => contracts.bili.riskControlHtml
    });
    let errHtml = '';
    try { await fetchVideoInfo('BV1NxnJ6SE4G'); } catch (e) { errHtml = e.message; }
    check('必须拦截：B 站返回 HTML 风控页时转换为明确可读的风控提示',
      errHtml.includes('非 JSON') && errHtml.includes('风控'));
  } finally {
    globalThis.fetch = origFetch;
  }
}

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
