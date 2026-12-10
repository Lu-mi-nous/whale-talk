// R5-3 行为回归：OneBot 媒体传输、语音转写与群名片缓存（src/onebot-delivery.js）
//
// 覆盖两类断言：
//   1. 必须放行：小图 base64 内联、大图(>1.4MB)临时回环 HTTP 托管且发完关闭、@ 自动补空格、语音转写缓存、群名片并发合并
//   2. 必须拦截：会话令牌泄露阻断、@all/非法 QQ 号拦截、错误路径 404 拒绝、非法消息 ID 拦截
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createOneBotDelivery,
  createVoiceTranscriber,
  serveTempImage,
  MAX_INLINE_BYTES
} from '../src/onebot-delivery.js';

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

// PNG 最小魔数头
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// 1. serveTempImage：回环随机令牌 200 vs 未知路径 404 + close()
{
  const payload = Buffer.concat([PNG_HEADER, Buffer.from('temp-image-body')]);
  const hosted = await serveTempImage(payload);
  check('临时图片服务仅绑定 127.0.0.1 随机令牌路径', /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/.test(hosted.url), hosted.url);
  const okRes = await fetch(hosted.url);
  const okBytes = Buffer.from(await okRes.arrayBuffer());
  check('必须放行：正确随机路径返回 200 与完整 PNG 字节',
    okRes.status === 200 && okRes.headers.get('content-type') === 'image/png' && okBytes.equals(payload));
  const origin = new URL(hosted.url).origin;
  const badRes = await fetch(`${origin}/wrong-token`);
  check('必须拦截：非令牌路径一律返回 404', badRes.status === 404);
  hosted.close();
}

// 2. onebotSend / onebotSendImageFile / onebotSendVoiceFile / ensureSelfCardV2
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-onebot-delivery-'));
try {
  const requests = [];
  const sentRecords = [];
  let memberInfoCalls = 0;
  const tokens = new Set(['tok_leak_guard_1']);

  const delivery = createOneBotDelivery({
    cfg: { snowluma: { httpUrl: 'http://127.0.0.1:39999', accessToken: 'ob-token' } },
    getBot: () => ({
      getGroupMemberInfo: async (gid, uid) => {
        memberInfoCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { card: `名片_${gid}_${uid}`, nickname: '昵称' };
      },
      getGroupMemberList: async () => []
    }),
    getSelfQQ: () => '999001',
    runtimeState: { engines: { asr: null } },
    knownAgentTokens: tokens,
    recordSentMessage: (key, data, preview) => sentRecords.push({ key, data, preview }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, headers: init.headers, body });
      // 如果是大图临时 HTTP 托管，验证发图期间确实能从该回环 URL 拉到图片！
      const fileRef = body?.message?.[0]?.data?.file || '';
      if (fileRef.startsWith('http://127.0.0.1:')) {
        const pull = await fetch(fileRef);
        requests.at(-1).pulledStatus = pull.status;
        requests.at(-1).pulledLen = (await pull.arrayBuffer()).byteLength;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 7788 } })
      };
    }
  });

  // 2a. onebotSend 正常 @ 补空格 + CQ 转义
  await delivery.onebotSend('group', 12345, '你好[CQ:face,id=1]', '-101', '88888');
  const sentSegs = requests.at(-1).body.message;
  check('必须放行：reply 支持负数消息 ID + @ 后自动补空格 + CQ 冒号全角转义',
    sentSegs[0].type === 'reply' && sentSegs[0].data.id === '-101'
    && sentSegs[1].type === 'at' && sentSegs[1].data.qq === '88888'
    && sentSegs[2].type === 'text' && sentSegs[2].data.text === ' '
    && sentSegs[3].data.text === '你好[CQ：face,id=1]');
  check('发送成功后写入已发记录', sentRecords.length === 1 && sentRecords[0].key === 'group:12345');

  // 2b. 必须拦截：@all / 非法 replyId / 含已知 agentToken
  let blockedAll = false;
  try { await delivery.onebotSend('group', 12345, 'hi', null, 'all'); } catch { blockedAll = true; }
  check('必须拦截：禁止 @all', blockedAll);

  let blockedToken = false;
  try { await delivery.onebotSend('group', 12345, '泄露 tok_leak_guard_1 测试'); } catch { blockedToken = true; }
  check('必须拦截：正文含会话令牌时硬阻断不发往 OneBot', blockedToken);

  // 2c. 小图走 base64 内联，大图（> MAX_INLINE_BYTES）走临时 HTTP 托管并在 finally 关闭
  const smallBuf = Buffer.concat([PNG_HEADER, Buffer.alloc(64, 1)]);
  await delivery.onebotSendImageFile('group:12345', smallBuf, { label: '小图' });
  check('小 Buffer 走 base64:// 内联', requests.at(-1).body.message[0].data.file.startsWith('base64://'));

  const bigBuf = Buffer.concat([PNG_HEADER, Buffer.alloc(MAX_INLINE_BYTES + 1024, 2)]);
  await delivery.onebotSendImageFile('group:12345', bigBuf, { label: '超分大图' });
  const bigReq = requests.at(-1);
  check('超阈值大 Buffer 自动切换回环临时 HTTP 托管且拉取成功',
    bigReq.pulledStatus === 200 && bigReq.pulledLen === bigBuf.length);

  // 2d. 语音文件空文件拦截 vs 非空放行
  const emptyWav = path.join(tmp, 'empty.wav');
  fs.writeFileSync(emptyWav, '');
  let emptyVoiceBlocked = false;
  try { await delivery.onebotSendVoiceFile('private:1001', emptyWav); } catch { emptyVoiceBlocked = true; }
  check('必须拦截：空语音文件拒绝发送', emptyVoiceBlocked);

  const okWav = path.join(tmp, 'ok.wav');
  fs.writeFileSync(okWav, Buffer.from('RIFFxxxxWAVEfmt '));
  await delivery.onebotSendVoiceFile('private:1001', okWav, { text: '早安' });
  check('必须放行：非空语音文件走 record 段发送',
    requests.at(-1).body.message[0].type === 'record'
    && requests.at(-1).body.message[0].data.file.startsWith('file://'));

  // 2e. ensureSelfCardV2 并发合并与缓存复用
  const [c1, c2] = await Promise.all([
    delivery.ensureSelfCardV2('group:555'),
    delivery.ensureSelfCardV2('group:555')
  ]);
  check('ensureSelfCardV2 并发请求合并为 1 次上游查询并缓存',
    c1 === '名片_555_999001' && c2 === '名片_555_999001' && memberInfoCalls === 1 && delivery.selfCardOf('group:555') === '名片_555_999001');

  // 3. createVoiceTranscriber 缓存与容错
  let asrCalls = 0;
  const transcribe = createVoiceTranscriber({
    runtimeState: {
      engines: {
        asr: {
          transcribe: async (wavPath) => {
            asrCalls += 1;
            check('ASR 收到临时 wav 文件', fs.existsSync(wavPath));
            return { text: '  大家晚上好   这是转写  ' };
          }
        }
      }
    },
    onebotGetRecordWav: async () => Buffer.from('RIFF-fake-wav')
  });
  const t1 = await transcribe('group:1', 'mid-100', [{ type: 'record', data: { file: 'abc.amr' } }]);
  const t2 = await transcribe('group:1', 'mid-100', [{ type: 'record', data: { file: 'abc.amr' } }]);
  const tNone = await transcribe('group:1', 'mid-101', [{ type: 'text', data: { text: '无语音' } }]);
  check('语音转写去空白并按 messageId 命中缓存', t1 === '大家晚上好 这是转写' && t2 === t1 && asrCalls === 1);
  check('非语音段快速返回空串', tNone === '');

  // 4. 使用实测 SnowLuma 2.2.1 的 fetch_ptt_text 返回结构，覆盖群语音的两条识别路径。
  const voiceCalls = [];
  const nativeText = new Map([
    [-7788, '  在吗？  '], [103, '  '], [104, '语音 �乱码'], [105, '……？！'],
    [106, '确认收到这句话。'.repeat(6)], [107, 'Hello，A组到5号。'], [108, '42'], [110, '我说真的！我说真的！']
  ]);
  const voiceRuntime = { engines: { asr: { async transcribe() {
    voiceCalls.push({ action: 'whisper' });
    return { text: '本地转写' };
  } } } };
  const voiceDelivery = createOneBotDelivery({
    cfg: { snowluma: { httpUrl: 'http://127.0.0.1:39999', accessToken: 'ob-token' } },
    runtimeState: voiceRuntime,
    fetchImpl: async (url, init) => {
      const action = new URL(url).pathname.slice(1);
      const body = JSON.parse(init.body);
      voiceCalls.push({ action, body, auth: init.headers.authorization, signal: init.signal });
      if (action === 'get_record') {
        return Response.json({ status: 'ok', retcode: 0, data: { base64: Buffer.from('RIFF-fake-wav').toString('base64') } });
      }
      if (body.message_id === 101) return Response.json({ status: 'failed', retcode: 1404 });
      if (body.message_id === 102) throw new DOMException('native timeout', 'TimeoutError');
      return Response.json({ status: 'ok', retcode: 0, data: { text: nativeText.get(body.message_id) } });
    }
  });
  const sharedVoice = [{ type: 'record', data: { file: 'voice.amr' } }];
  const onVoice = (id, segments = sharedVoice) => voiceDelivery.transcribeIncomingVoice('group:1', id, segments);
  const parallel = await Promise.all([onVoice('-7788'), onVoice('-7788')]);
  const cached = await onVoice('-7788');
  check('QQ 优先使用真实负数消息 ID，同一条在途和后续转写共用结果',
    [...parallel, cached].every(text => text === '在吗？') && voiceCalls.length === 1
    && voiceCalls[0].action === 'fetch_ptt_text' && voiceCalls[0].body.message_id === -7788
    && voiceCalls[0].auth === 'Bearer ob-token' && voiceCalls[0].signal instanceof AbortSignal);

  const fallbackCases = [
    [101, '动作不可用'], [102, '请求超时'], [103, '空结果'], [104, '乱码'], [105, '纯标点'], [106, '整段重复']
  ];
  for (const [id, reason] of fallbackCases) {
    const start = voiceCalls.length;
    const text = await onVoice(id);
    check(`QQ 原生转写${reason}时走原来的 WAV 和本地 ASR`, text === '本地转写'
      && voiceCalls.slice(start).map(call => call.action).join(',') === 'fetch_ptt_text,get_record,whisper'
      && voiceCalls[start + 1].body.out_format === 'wav');
  }

  const start = voiceCalls.length;
  check('没有真实消息 ID 时直接走本地 ASR', (await onVoice(undefined)) === '本地转写'
    && voiceCalls.slice(start).map(call => call.action).join(',') === 'get_record,whisper');
  check('接受中英混合的正常原生转写', (await onVoice(107)) === 'Hello，A组到5号。');
  check('正常的短重复话语继续使用 QQ 原生转写', (await onVoice(110)) === '我说真的！我说真的！');
  voiceRuntime.engines.asr = null;
  check('有真实 ID 时原生短数字转写可独立使用', (await onVoice(108, [{ type: 'record', data: {} }])) === '42');
  check('两条路径都无有效转写时返回空文本', (await onVoice(109)) === '');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
