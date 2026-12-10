import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { COSYVOICE_IDLE_MS, createCosyVoiceEngine } from '../src/cosyvoice-tts.js';
import { createAutoVoicePlanner } from '../src/auto-voice.js';
import { createQQSender } from '../src/pipeline/qq-send.js';
import { createMessagingCommands } from '../src/console/commands/messaging.js';
import { createStickersCommands } from '../src/console/commands/stickers.js';
import { create as createTtsPlugin } from '../plugins/tts/index.js';
import { normalizeCosyVoiceUrl, voiceDeliverySchema } from '../src/voice-delivery.js';

const temp = fs.realpathSync(os.tmpdir());
const outDir = fs.mkdtempSync(path.join(temp, 'qqb-cosyvoice-'));
const config = { enabled: true, provider: 'cosyvoice3', voiceMode: 'model', speed: 1, probability: 1, maxPerHour: 60 };
const cfg = { socialV2: { tts: config } };
const requests = [];
const sent = [];
let ready = false;
let audioRevision = 1;
let failSynthesis = false;
const pcm = Buffer.alloc(44 + 4800);
pcm.write('RIFF', 0);
pcm.writeUInt32LE(pcm.length - 8, 4);
pcm.write('WAVEfmt ', 8);
pcm.writeUInt32LE(16, 16);
pcm.writeUInt16LE(1, 20);
pcm.writeUInt16LE(1, 22);
pcm.writeUInt32LE(24000, 24);
pcm.writeUInt32LE(48000, 28);
pcm.writeUInt16LE(2, 32);
pcm.writeUInt16LE(16, 34);
pcm.write('data', 36);
pcm.writeUInt32LE(4800, 40);

const fetchImpl = async (url, request) => {
  if (url.endsWith('/status')) return Response.json({ service: 'cosyvoice3', ready, voice: '达妮娅', model: 'fixture', device: 'cpu', audioRevision });
  assert.equal(url, 'http://127.0.0.1:50000/api/tts/v1/speak');
  requests.push(JSON.parse(request.body));
  return new Response(failSynthesis ? 'busy' : pcm, {
    status: failSynthesis ? 503 : 200, headers: { 'content-type': 'audio/wav' }
  });
};
const engine = createCosyVoiceEngine({ getConfig: () => config, fetchImpl, outDir });
const state = { sendTimes: [], ttsTimes: [], wakeConfig: {} };
const sendVoiceFile = (key, file, { text }) => {
  assert.equal(path.dirname(file), outDir);
  sent.push({ key, text, voice: true });
};
const plugin = createTtsPlugin({
  config: { get: () => config },
  social: { getState: () => state, save() {} },
  send: { voiceFile: sendVoiceFile },
  activity() {},
  log() {}
});
const fetchBefore = globalThis.fetch;

async function testOnDemand() {
  const localDir = path.join(outDir, 'local-cosyvoice');
  const pythonDir = path.join(localDir, '.venv', 'Scripts');
  fs.mkdirSync(pythonDir, { recursive: true });
  fs.writeFileSync(path.join(pythonDir, 'python.exe'), '');
  fs.writeFileSync(path.join(localDir, 'local_webui.py'), '');

  const settings = { ...config, enabled: true };
  const processes = [];
  let current = null;
  let external = false;
  let occupied = false;
  let starting = Promise.withResolvers();
  let enteredSynthesis = Promise.withResolvers();
  let finishSynthesis = Promise.withResolvers();
  const idleMs = 60;
  const managed = createCosyVoiceEngine({
    getConfig: () => settings, outDir, localDir, idleMs,
    spawnImpl(python, args, options) {
      assert.equal(python, path.join(pythonDir, 'python.exe'));
      assert.deepEqual(args.slice(-3), ['--port', '50000', '--bridge-managed']);
      assert.equal(options.windowsHide, true);
      assert.equal(current, null, '同一端口只能有一个桥接创建的进程');
      const process = new EventEmitter();
      process.stdin = new PassThrough();
      const closed = Promise.withResolvers();
      const worker = { ready: false, closed };
      processes.push(worker);
      current = worker;
      process.stdin.on('finish', () => {
        current = null;
        process.emit('exit', 0, null);
        closed.resolve();
      });
      starting.resolve(worker);
      return process;
    },
    async fetchImpl(url) {
      if (url.endsWith('/status')) {
        if (external || current?.ready) {
          return Response.json({ service: 'cosyvoice3', ready: true, model: 'test-on-demand', voice: '达妮娅' });
        }
        if (occupied) return new Response(null, { status: 404 });
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      }
      enteredSynthesis.resolve();
      await finishSynthesis.promise;
      return new Response(pcm, { headers: { 'content-type': 'audio/wav' } });
    }
  });

  try {
    assert.equal(await managed.refreshHealth(), false);
    assert.equal(managed.available(), true);
    assert.equal(managed.status().state, 'idle');
    assert.equal((await managed.speak('')).ok, false);
    settings.enabled = false;
    assert.equal((await managed.speak('停用时')).ok, false);
    settings.enabled = true;
    occupied = true;
    assert.match((await managed.speak('端口被占用')).error, /404/);
    occupied = false;
    assert.equal(processes.length, 0, '探活、无效请求、停用和端口被占用都不启动进程');

    const first = managed.speak('首次冷启动。');
    const second = managed.speak('第二条共用启动中的进程。');
    const worker = await Promise.race([starting.promise, first.then(() => assert.fail('应在合成前启动服务'))]);
    assert.equal(managed.status().state, 'starting');
    worker.ready = true;
    await Promise.race([enteredSynthesis.promise, first.then(() => assert.fail('应进入合成'))]);
    await sleep(idleMs * 2);
    assert.equal(processes.length, 1);
    assert.equal(current, worker, '有合成任务时不得空闲退出');
    finishSynthesis.resolve();
    assert.deepEqual((await Promise.all([first, second])).map(result => result.ok), [true, true]);
    assert.equal(processes.length, 1, '排队请求复用进程');
    await sleep(idleMs * 3);
    assert.equal(current, null, '最后一条请求完成并空闲后关闭进程');
    assert.equal(await managed.refreshHealth(), false);
    assert.equal(managed.status().state, 'idle');
    assert.equal(processes.length, 1, '空闲后的探活不重新拉起进程');

    external = true;
    assert.equal((await managed.speak('已有独立启动的服务。')).ok, true);
    assert.equal(processes.length, 1, '已有本机服务时继续使用它');
    external = false;

    starting = Promise.withResolvers();
    const pendingStartup = managed.speak('再次触发冷启动。');
    const secondWorker = await Promise.race([
      starting.promise, pendingStartup.then(() => assert.fail('应启动新服务'))
    ]);
    managed.shutdown();
    await secondWorker.closed.promise;
    assert.equal((await pendingStartup).ok, false, '停用撤销正在等待的冷启动');
    assert.equal(processes.length, 2);
    assert.equal(managed.available(), false);
  } finally {
    finishSynthesis.resolve();
    managed.shutdown();
  }
}

try {
  assert.equal(COSYVOICE_IDLE_MS, 2 * 60_000);
  assert.equal(normalizeCosyVoiceUrl('http://localhost:50000/'), 'http://localhost:50000');
  assert.equal(normalizeCosyVoiceUrl('http://example.com:50000'), '');
  assert.equal(normalizeCosyVoiceUrl('http://127.0.0.1:50000/test'), '');
  assert.equal(await engine.refreshHealth(), false);
  ready = true;
  assert.equal(await engine.refreshHealth(), true);

  const voice = { instruction: '轻声安慰，句尾收轻。', emphasis: ['一会儿'], speed: 0.92 };
  const stickers = createStickersCommands({
    config: { cfg, ttsNum: n => n },
    operations: { live: { currentMode: 'whale', ttsEngine: engine } },
    sessions: { getSocialV2State: () => state },
    media: { onebotSendVoiceFile: sendVoiceFile },
    policy: { modeAllowed: () => true }
  });
  assert.equal((await stickers.sendVoice({ key: 'group:1', text: '坐一会儿。', voice })).speed, 0.92);
  assert.deepEqual(requests.at(-1), { text: '坐一会儿。', ...voice });
  assert.deepEqual(sent.at(-1), { key: 'group:1', text: '坐一会儿。', voice: true });
  assert.equal((await engine.speak('坐一会儿。', { voice })).cached, true);
  const otherFocus = { ...voice, emphasis: ['坐'] };
  assert.equal((await engine.speak('坐一会儿。', { voice: otherFocus })).cached, false);
  assert.deepEqual(requests.at(-1), { text: '坐一会儿。', ...otherFocus });
  audioRevision += 1;
  assert.equal(await engine.refreshHealth(), true);
  assert.equal((await engine.speak('坐一会儿。', { voice })).cached, false);
  const longLine = '其实我只是想在天气没变之前走到巷子尽头看看';
  assert.equal((await engine.speak(longLine, { voice })).ok, true);
  assert.equal(requests.at(-1).text, longLine + '。');
  assert.equal((await engine.speak('坐一会儿。', { voice: { ...voice, speed: 1.12 } })).cached, false);

  globalThis.fetch = fetchImpl;
  assert.equal((await plugin.start()).available, true);
  plugin.engine.speak = engine.speak;
  const planned = [];
  let failReading = false;
  let holdReading;
  const generatedReading = { instruction: '带点揶揄，末尾放轻。', emphasis: ['理直气壮'], speed: 1.04 };
  const sender = createQQSender({
    log() {},
    getTtsPlugin: () => plugin,
    planAutoVoice: createAutoVoicePlanner({
      getModelConfig: () => ({}),
      getRecentMessages: () => [{ text: '你就说我帅不帅' }],
      createSummarizerFn: () => async (prompt) => {
        planned.push(JSON.parse(prompt));
        if (failReading) throw new Error('fixture timeout');
        await holdReading?.();
        return JSON.stringify(generatedReading);
      }
    }),
    sendQueue: { enqueue: (_key, run) => run() },
    onebotSend: (kind, id, text) => { sent.push({ key: kind + ':' + id, text, voice: false }); }
  });
  const messages = createMessagingCommands({
    config: { cfg },
    operations: { live: { currentMode: 'whale' } },
    sessions: { getSocialV2State: () => state },
    social: { modeAllowed: () => true, computeGapsV2: () => [] },
    messaging: { sendMessagesV2: sender.sendMessagesV2, normalizeMessagesInput: x => x, stripLeadingMetaMarkers: x => x }
  });
  const send = (text, selected) => messages.sendMessage({
    body: { key: 'group:2', messages: [text], voice: selected },
    headerToken: 'fixture', agentTokenOk: () => true, toolEnabled: () => true
  });
  // 复用用户报告重音偏移的实际台词，验证发送层保留整句读法。
  const reply = '帅得这么理直气壮，行吧';
  const replyVoice = voiceDeliverySchema.parse({ instruction: '有点调侃，句尾放轻。', emphasis: ['这么'], speed: 1.05 });
  assert.equal((await send(reply, replyVoice)).ok, true);
  assert.deepEqual(requests.at(-1), { text: reply + '。', ...replyVoice });
  assert.deepEqual(sent.at(-1), { key: 'group:2', text: reply, voice: true });
  assert.equal(planned.length, 0);

  assert.equal((await send(reply)).ok, true);
  assert.equal(planned.length, 1);
  assert.equal(planned[0].line, reply);
  assert.deepEqual(requests.at(-1), { text: reply + '。', ...generatedReading });
  assert.deepEqual(sent.at(-1), { key: 'group:2', text: reply, voice: true });

  config.probability = 0;
  const beforeText = requests.length;
  const textReply = '你可真有把握';
  assert.equal((await send(textReply, { ...replyVoice, emphasis: ['真有把握'] })).ok, true);
  assert.equal(requests.length, beforeText);
  assert.equal(planned.length, 1);
  assert.deepEqual(sent.at(-1), { key: 'group:2', text: textReply, voice: false });
  config.probability = 1;

  config.voiceMode = 'fixed';
  config.defaultInstruction = '平静地说';
  config.speed = 0.98;
  assert.equal((await send('等到天亮。', voice)).ok, true);
  assert.deepEqual(requests.at(-1), { text: '等到天亮。', instruction: '平静地说', speed: 0.98 });
  assert.equal(planned.length, 1);

  config.voiceMode = 'model';
  failReading = true;
  const beforeFailedReading = requests.length;
  assert.equal((await send('我可还没说完')).ok, true);
  assert.equal(planned.length, 2);
  assert.equal(requests.length, beforeFailedReading);
  assert.deepEqual(sent.at(-1), { key: 'group:2', text: '我可还没说完', voice: false });

  failSynthesis = true;
  assert.equal((await send('先在这里等。', { ...voice, emphasis: ['这里'] })).ok, true);
  assert.equal(requests.length, beforeFailedReading + 1);
  assert.deepEqual(sent.at(-1), { key: 'group:2', text: '先在这里等。', voice: false });

  failReading = false;
  const enteredReading = Promise.withResolvers();
  const finishReading = Promise.withResolvers();
  holdReading = () => {
    enteredReading.resolve();
    return finishReading.promise;
  };
  const beforeStop = requests.length;
  const pending = send(reply);
  await Promise.race([enteredReading.promise, pending.then(() => assert.fail('应先进入读法请求'))]);
  await plugin.stop();
  finishReading.resolve();
  assert.equal((await pending).ok, true);
  assert.equal(requests.length, beforeStop);
  assert.deepEqual(sent.at(-1), { key: 'group:2', text: reply, voice: false });
  console.log('PASS CosyVoice3 主动语音、抽中后补选读法、重读词与缓存、固定模式、失败回退和停用撤销');
  await testOnDemand();
  console.log('PASS CosyVoice3 按需启动、排队复用、空闲回收、占用端口和冷启动撤销');
} finally {
  globalThis.fetch = fetchBefore;
  plugin.stop();
  engine.shutdown();
  assert.equal(path.dirname(fs.realpathSync(outDir)), temp);
  fs.rmSync(outDir, { recursive: true, force: true });
}
