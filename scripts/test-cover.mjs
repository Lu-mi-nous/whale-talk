import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { create as createCover } from '../plugins/local-cover/index.js';
import { createCoverRenderer, probeCoverRuntime } from '../plugins/local-cover/worker.js';
import { create as createBili } from '../plugins/bili/index.js';
import { createBiliMusic } from '../plugins/bili/lib/music.js';
import { withMusicAudio } from '../plugins/bili/lib/music-audio.js';
import { createBiliMusicDispatch } from '../src/pipeline/bili-music.js';
import { createToolEventHandler } from '../src/pipeline/dsh-handlers/tool-events.js';
import { createPluginContext } from '../src/plugins/context.js';

// AstrBot 本地插件 verified_sources.json 中核对过的《雨爱（司凤版）》及其 73 秒副歌。
const track = {
  bvid: 'BV1i2h96bEwj', cid: 1234, page: 1, title: '雨爱（司凤版）', durationSec: 226,
  url: 'https://www.bilibili.com/video/BV1i2h96bEwj'
};
const key = 'group:10001';
const flush = () => new Promise((resolve) => setImmediate(resolve));
const nativeCover = createCover({ root: process.cwd(), config: { get: () => ({ enabled: false }) } });

function fixture({ available = true, render, choices = [track], getAgentState, coverRequestStore } = {}) {
  const replies = [];
  const voices = [];
  const finds = [];
  const runs = [];
  const records = [];
  let allowed = true;
  const cover = {
    status: () => available ? { ok: true, seconds: 24 } : { ok: false, error: '本地翻唱未开启' },
    resolve: nativeCover.resolve,
    render: async (source, timing, send, options) => {
      runs.push({ source, timing });
      if (render) await render(options);
      options.signal.throwIfAborted();
      await send('rendered.wav');
    }
  };
  const music = createBiliMusic({
    enabled: () => true,
    coverRequestStore,
    find: async (query) => {
      finds.push(query);
      return { entries: choices, specificVideo: query.startsWith('BV') || query.startsWith('https:') };
    },
    prepare: async (selection, mode, send) => {
      const source = mode === 'source' ? 'bilibili-source.mp4' : 'original.m4a';
      return send({ path: source, mode, title: selection.title });
    }
  });
  music.start();
  const dispatch = createBiliMusicDispatch({
    biliApi: { handleMusicChat: music.handleChat, handleMusicAgent: music.handleAgent },
    getAuth: () => ({}), isAllowed: () => allowed, isTokenFused: () => false,
    sendQueue: { enqueue: (_key, run) => run() }, getCoverPlugin: () => cover,
    getAgentState,
    recordSent: (_key, message, source) => { records.push({ message, source }); },
    sendText: async (_kind, _id, text) => { replies.push(text); },
    sendVoice: async (room, file, { text }) => { voices.push({ room, file, text }); }
  });
  return {
    replies, voices, finds, runs, records, block: () => { allowed = false; },
    chat: (text, userId = 20001, room = key, messageId) => dispatch.handleChat({
      key: room, event: { self_id: 9, user_id: userId, message_id: messageId, message: [{ type: 'text', data: { text } }] }
    }),
    agent: (args, guard) => dispatch.handleAgent({ key, token: 'fixture', ...args }, guard)
  };
}

let pass = 0;
let fail = 0;
async function check(name, run) {
  try { await run(); pass++; console.log(`PASS ${name}`); }
  catch (error) { fail++; console.log(`FAIL ${name}：${error.stack || error.message}`); }
}

await check('控制台开关和数字按配置类型保存，越界值不写入', () => {
  const config = {};
  const items = new Map();
  createCover({
    root: process.cwd(),
    config: { get: () => config, set: (name, value) => { config[name] = value; } },
    console: { registerConfigItems: (fields) => { for (const item of fields) items.set(item.key, item); } }
  });
  items.get('enabled').set('true');
  items.get('seconds').set('120');
  assert.throws(() => items.get('seconds').set('4'), /5 到 120/);
  assert.throws(() => items.get('seconds').set('121'), /5 到 120/);
  assert.throws(() => items.get('seconds').set('5.5'), /整数/);
  assert.throws(() => items.get('device').set('bad'), /设备/);
  assert.deepEqual(config, { enabled: true, seconds: 120 });
});

await check('原有版本和副歌由本地翻唱插件解析，完成后发 QQ 语音', async () => {
  const f = fixture();
  assert.equal(await f.chat('原调翻唱 雨爱（司凤版） 副歌'), true);
  await flush();
  assert.deepEqual(f.finds, [track.bvid]);
  assert.deepEqual(f.runs, [{ source: 'bilibili-source.mp4', timing: { startSeconds: 73, seconds: 24 } }]);
  assert.match(f.replies[0], /开始翻唱/);
  assert.deepEqual(f.voices, [{ room: key, file: 'rendered.wav', text: `原调翻唱 ${track.title}` }]);
});

await check('同一条 QQ 请求渲染一次，重启后仍去重，新消息可以点同一首', async () => {
  const tempRoot = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(tempRoot, 'qqb-cover-receipts-'));
  try {
    const biliDir = fileURLToPath(new URL('../plugins/bili/', import.meta.url));
    const manifest = JSON.parse(await fs.readFile(path.join(biliDir, 'manifest.json'), 'utf8'));
    const hostContext = () => createPluginContext({ manifest, dir: biliDir, root: dir });
    const store = () => hostContext().state.store('cover-requests.json', { defaults: () => ({ items: [] }) });
    const origin = { messageId: '-1446525988', seq: 3801, userId: '20001' };
    let wake = { wakeSeqAt: origin.seq, activeWakeMessage: origin, unread: [origin] };
    const getAgentState = () => wake;
    const args = { action: 'cover', query: track.bvid, seconds: -1 };
    const emptySearch = { key, requestId: `message:${origin.messageId}`, action: 'search', query: '' };
    const freshPlugin = createBili(hostContext());
    freshPlugin.start();
    try {
      assert.equal((await freshPlugin.music.handleAgent(emptySearch, { allowed: () => true })).status, 400);
    } finally { freshPlugin.stop(); }
    const f = fixture({ getAgentState, coverRequestStore: store() });
    assert.equal((await f.agent(args)).queued, 'cover');
    assert.equal((await f.agent(args)).alreadyAccepted, 'cover');
    assert.equal(await f.chat(`原调翻唱 ${track.bvid} 0 -1`, 20001, key, origin.messageId), true);
    await flush();
    assert.equal(f.finds.length, 1);
    assert.equal(f.runs.length, 1);
    assert.equal(f.replies.length, 1);
    assert.equal(f.voices.length, 1);
    assert.deepEqual(f.records.map((record) => record.source.messageId), [origin.messageId, origin.messageId]);
    assert.deepEqual(f.records.at(-1).message, { text: `原调翻唱 ${track.title}`, isVoice: true });

    const nextBridge = fixture({ getAgentState, coverRequestStore: store() });
    wake = { wakeSeqAt: 0, lastWakeReason: 'proactiveCheck', unread: [], recentMessages: [origin] };
    assert.equal((await nextBridge.agent({ action: 'search', query: track.bvid })).status, 409);
    assert.equal((await nextBridge.agent(args)).status, 409);
    const photo = { messageId: '1981110450', seq: 3802, plain: '[图片]' };
    wake = { wakeSeqAt: photo.seq, lastWakeReason: 'proactiveCheck', unread: [photo], recentMessages: [origin, photo] };
    assert.equal((await nextBridge.agent(args)).status, 409);
    wake = { wakeSeqAt: origin.seq, activeWakeMessage: origin, unread: [] };
    assert.equal((await nextBridge.agent({ action: 'search', query: track.bvid })).alreadyAccepted, 'cover');
    assert.equal((await nextBridge.agent(args)).alreadyAccepted, 'cover');
    assert.equal(nextBridge.finds.length, 0);
    assert.equal(nextBridge.replies.length, 0);
    assert.equal(nextBridge.runs.length, 0);

    const fresh = { ...origin, seq: 3802, messageId: '1446525989' };
    wake = { wakeSeqAt: fresh.seq, unread: [fresh] };
    assert.equal((await nextBridge.agent(args)).queued, 'cover');
    await flush();
    assert.equal(nextBridge.voices.length, 1);
    assert.equal(store().read().items.length, 2);
    const reloadedPlugin = createBili(hostContext());
    reloadedPlugin.start();
    try {
      assert.equal((await reloadedPlugin.music.handleAgent(emptySearch, { allowed: () => true })).alreadyAccepted, 'cover');
    } finally { reloadedPlugin.stop(); }
  } finally {
    assert.equal(path.dirname(await fs.realpath(dir)), tempRoot);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

await check('候选选择仅属于原会话的请求者，整首从头合成', async () => {
  const f = fixture({ choices: [track, { ...track, cid: 5678, page: 2, title: '另一演唱版' }] });
  assert.equal(await f.chat(`/原调翻唱 ${track.bvid} 0 -1`), true);
  assert.match(f.replies.at(-1), /回复序号选定/);
  assert.equal(await f.chat('2', 20002), false);
  assert.equal(await f.chat('2', 20001, 'group:10002'), false);
  assert.equal(await f.chat('2'), true);
  await flush();
  assert.deepEqual(f.runs[0].timing, { startSeconds: 0, seconds: -1 });
  assert.match(f.voices[0].text, /另一演唱版/);
});

await check('无权限和非法截取不拉音源，关闭翻唱时仍可原样取歌', async () => {
  const off = fixture({ available: false });
  assert.equal(await off.chat(`原调翻唱 ${track.bvid}`), true);
  assert.match(off.replies.at(-1), /未开启/);
  assert.deepEqual(off.finds, []);
  assert.equal(await off.agent({ action: 'cover', query: track.bvid }, () => false).then((x) => x.status), 403);
  const selected = await off.agent({ action: 'search', query: track.bvid });
  assert.equal((await off.agent({ action: 'play', selectionId: selected.selectionId, index: 1 })).sent, 'voice');
  assert.equal(off.voices.at(-1).file, 'original.m4a');

  const on = fixture();
  assert.equal(await on.chat(`原调翻唱 ${track.bvid} 10 -1`), true);
  assert.match(on.replies.at(-1), /整首/);
  assert.equal(await on.chat(`原调翻唱 ${track.bvid} 0 121`), true);
  assert.match(on.replies.at(-1), /5–120 秒/);
  assert.deepEqual(on.finds, []);
  on.block();
  assert.equal(await on.chat(`原调翻唱 ${track.bvid}`), false);
});

await check('翻唱在后台排队，取消后不继续发送，模型也可提交指定片段', async () => {
  const entered = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const f = fixture({ render: async ({ signal }) => {
    entered.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    finished.resolve();
  } });
  assert.equal(await f.chat(`原调翻唱 ${track.bvid} 73 5`), true);
  await entered.promise;
  assert.deepEqual(f.voices, []);
  assert.equal(await f.chat('取消翻唱'), true);
  await finished.promise;
  await flush();
  assert.match(f.replies.at(-1), /已取消翻唱/);
  assert.deepEqual(f.voices, []);

  const a = fixture();
  const accepted = await a.agent({ action: 'cover', query: track.url, startSeconds: 73, seconds: 120 });
  assert.equal(accepted.queued, 'cover');
  await flush();
  assert.equal(a.voices.length, 1);
  assert.deepEqual(a.runs[0].timing, { startSeconds: 73, seconds: 120 });
});

await check('原音轨通过现有受限下载器交给渲染器，用完即清理', async () => {
  const bytes = Buffer.from('fixture audio');
  let input;
  await withMusicAudio(track, 'source', async (source) => {
    input = source.path;
    assert.deepEqual(await fs.readFile(input), bytes);
  }, {
    ffmpeg: null,
    resolveAudio: async () => ['https://upos-sz-mirror.example.bilivideo.com/audio.m4s'],
    fetchImpl: async (_url, request) => {
      assert.equal(request.redirect, 'manual');
      return new Response(bytes);
    }
  });
  await assert.rejects(fs.stat(input), { code: 'ENOENT' });
});

await check('本地 worker 使用明确的音源、参考和范围，并验证 WAV 后再交付', async () => {
  assert.equal(probeCoverRuntime(process.cwd(), {}, null).ok, false);
  let output;
  const make = (valid) => createCoverRenderer({ script: 'fixture.py', run: async (python, args) => {
    assert.equal(python, 'fixture-python');
    assert.deepEqual(args.slice(5, 7), ['song.mp4', 'voice.wav']);
    assert.deepEqual(args.slice(8, 12), ['--start', '73', '--seconds', '5']);
    output = args[7];
    const wav = Buffer.alloc(60);
    if (valid) { wav.write('RIFF'); wav.write('WAVE', 8); }
    await fs.writeFile(output, wav);
  } });
  const run = (valid, send) => make(valid)('song.mp4', { python: 'fixture-python', reference: 'voice.wav' },
    { startSeconds: 73, seconds: 5 }, send, new AbortController().signal);
  await run(true, async (file) => assert.equal((await fs.stat(file)).size, 60));
  await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  await assert.rejects(run(false, () => assert.fail('无效 WAV 不应交付')), /可用的 WAV/);
  await assert.rejects(fs.stat(output), { code: 'ENOENT' });
});

await check('DSH 把已受理的翻唱算作回复，候选查询仍等待选曲', () => {
  const succeeded = new Set();
  const handler = createToolEventHandler({
    runtime: { sendToolAttemptedSessions: new Set(), sendToolSucceededSessions: succeeded,
      pendingSendToolCalls: new Map(), toolCallNames: new Map() },
    tools: { sanitizeToolArgs: JSON.stringify, appendToolLog() {}, isSendToolName: () => false },
    metrics: {}, social: { getSocialV2State: () => ({}) }, lifecycle: {}
  });
  const put = (sessionId, result) => {
    const callId = sessionId;
    handler.handleToolCall({ sessionId, event: { data: { callId, name: 'mcp__snowluma__qq_bili_music', arguments: { action: 'cover' } } } }, key);
    handler.handleToolResult({ sessionId, event: { data: { message: {
      source: { callId }, content: [{ text: JSON.stringify(result) }]
    } } } }, key);
  };
  put('choices', { ok: true, choices: [] });
  put('queued', { ok: true, queued: 'cover' });
  put('already-accepted', { ok: true, alreadyAccepted: 'cover' });
  assert.deepEqual([...succeeded], ['queued', 'already-accepted']);
});

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
