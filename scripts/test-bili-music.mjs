import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createBiliApi } from '../src/bili-api.js';
import { createBiliMusicDispatch } from '../src/pipeline/bili-music.js';
import { createOneBotDelivery } from '../src/onebot-delivery.js';
import { createToolEventHandler } from '../src/pipeline/dsh-handlers/tool-events.js';
import { isAgentRouteAllowed } from '../src/console/agent-routes.js';
import { handle as handleBiliRoute } from '../src/console/routes/14-bili.js';
import { findFfmpeg } from '../src/plugin-api/process.js';
import { createBiliMusic } from '../plugins/bili/lib/music.js';
import { findMusicCandidates } from '../plugins/bili/lib/music-sources.js';
import { withMusicAudio } from '../plugins/bili/lib/music-audio.js';

const bvid = 'BV1234567890';
const group = 'group:10001';
const priv = 'private:20002';
const video = {
  bvid, title: '同名歌曲', owner: '某 UP 主',
  pages: Array.from({ length: 12 }, (_, i) => ({ page: i + 1, cid: 100 + i, part: `版本 ${i + 1}`, durationSec: 120 + i }))
};
const videoDetails = async (id) => {
  assert.ok(id.bvid === bvid || id.aid === 42);
  return video;
};
const lyric = '我呜哩耶嘿哈撒给我是废废已废废';
async function find(query, auth, opts = {}) {
  if (query === lyric) return { entries: [
    { bvid, cid: 401, page: 1, title: '我悟了耶嘿哈撒给，我是废废已废废', durationSec: 276 },
    { bvid, cid: 402, page: 1, title: lyric, durationSec: 35 }
  ] };
  if (query === '同名') return { entries: [
    { bvid, cid: 501, page: 1, title: '同名', durationSec: 120 },
    { bvid, cid: 502, page: 1, title: '《同名》', durationSec: 96 }
  ] };
  if (query === '搜不到的歌') return { entries: [] };
  return findMusicCandidates(query, auth, { ...opts, videoDetails, search: async () => [{ bvid }] });
}
const ffmpeg = findFfmpeg();
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qqb-bili-music-test-'));
const fixture = path.join(dir, 'fixture.m4a');
const uploads = [];
const messages = [];
let now = 1;
let permitted = true;
let tokenFused = false;
let transport = 'ok';
const resolved = [];

const oneBot = createOneBotDelivery({
  cfg: { snowluma: { httpUrl: 'http://mock.invalid' } },
  fetchImpl: async (url, request) => {
    const args = JSON.parse(request.body);
    const file = args.file ?? args.message?.[0].data.file.slice('file://'.length);
    assert.ok((await fs.stat(file)).size > 0);
    uploads.push({ action: new URL(url).pathname, args, file });
    if (transport === 'timeout') throw new Error('read timeout');
    if (transport === 'failed') return Response.json({ status: 'failed', retcode: 1400 });
    return Response.json({ status: 'ok', retcode: 0, data: { file_id: 'fid', message_id: 999 } });
  }
});

const music = createBiliMusic({
  enabled: () => true,
  find,
  now: () => now,
  prepare: async (track, mode, send) => {
    resolved.push({ cid: track.cid, page: track.page });
    return send({ path: fixture, name: `歌曲-P${track.page}.m4a`, mode, title: track.title });
  }
});
const dispatch = createBiliMusicDispatch({
  biliApi: createBiliApi({ getCapability: () => ({ music }) }),
  getAuth: () => ({}), isAllowed: () => permitted, isTokenFused: () => tokenFused,
  sendQueue: { enqueue: (key, fn) => Promise.resolve().then(fn) },
  sendText: (kind, id, text) => messages.push({ key: `${kind}:${id}`, text }),
  sendVoice: oneBot.onebotSendVoiceFile, sendFile: oneBot.onebotSendAudioDownload
});
const chat = (key, user, text, shareCard, context = {}) => dispatch.handleChat({
  key, event: { user_id: user, self_id: 9, message: [{ type: 'text', data: { text } }] }, shareCard, ...context
});

try {
  await fs.writeFile(fixture, 'QQ 投递契约测试样本');
  music.start();

  const short = await findMusicCandidates('b23.tv/abc', {}, { videoDetails, fetchImpl: async (url, init) => {
    assert.equal(url.href, 'https://b23.tv/abc');
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: `https://www.bilibili.com/video/${bvid}/?p=11` } });
  } });
  assert.equal(short.entries[0].cid, 110);
  assert.equal(short.entries[0].page, 11);
  await assert.rejects(findMusicCandidates('b23.tv/abc', {}, {
    videoDetails, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://other.invalid/video/BV1234567890' } })
  }), /B 站视频链接/);
  await assert.rejects(find(`https://www.bilibili.com/video/${bvid}/?p=13`, {}), /没有找到这个分 P/);
  assert.equal((await find('av42', {})).morePages, true);
  assert.equal((await find('歌名', {})).entries[0].cid, 100);
  console.log('PASS 链接、短链及搜索都保留准确的分 P');

  assert.equal(await chat(group, 20001, `/取歌 ${bvid}`), true);
  assert.match(messages.at(-1).text, /2\. 同名歌曲 · P2 版本 2 · 2:01/);
  assert.equal(await chat(group, 20002, '2 下载'), false);
  assert.equal(await chat(priv, 20001, '2 下载'), false);
  assert.equal(await chat(group, 20001, '11'), true);
  assert.match(messages.at(-1).text, /1 到 10/);
  assert.equal(await chat(group, 20001, '2 下载'), true);
  assert.deepEqual(resolved.at(-1), { cid: 101, page: 2 });
  assert.equal(uploads.at(-1).action, '/upload_group_file');
  assert.equal(uploads.at(-1).args.group_id, 10001);
  assert.equal(uploads.at(-1).args.name, '歌曲-P2.m4a');
  assert.equal(await chat(group, 20001, '2'), false);
  await chat(priv, 20002, '下载 歌名');
  await chat(priv, 20002, '1');
  assert.equal(uploads.at(-1).action, '/upload_private_file');
  assert.equal(uploads.at(-1).args.user_id, 20002);
  await chat(group, 20001, '取歌', { url: `https://www.bilibili.com/video/${bvid}?p=3` });
  await chat(group, 20001, '1');
  assert.deepEqual(resolved.at(-1), { cid: 102, page: 3 });
  assert.equal(uploads.at(-1).action, '/send_group_msg');
  assert.equal(uploads.at(-1).args.message[0].type, 'record');
  console.log('PASS 群聊和私聊按发起人选择语音或文件');

  const addressed = { mentions: ['9'] };
  const beforeMusic = uploads.length;
  assert.equal(await chat(group, 20001, `唱个${lyric}`), false);
  assert.equal(await chat(group, 20001, `唱个${lyric}`, null, { mentions: ['8'] }), false);
  assert.equal(await chat(group, 20001, `唱个${lyric}`, null, {
    ...addressed, cfg: { socialV2: { replyGate: { direct: { atMention: 'off' } } } }
  }), false);
  assert.equal(await chat(group, 20001, '唱首你自己编的', null, addressed), false);
  assert.equal(uploads.length, beforeMusic);
  assert.equal(await chat(group, 20001, `唱个${lyric}`, null, addressed), true);
  assert.equal(uploads.length, beforeMusic + 1);
  assert.deepEqual(resolved.at(-1), { cid: 402, page: 1 });
  await chat(group, 20001, '来一首《同名》', null, addressed);
  assert.equal(uploads.length, beforeMusic + 1);
  assert.match(messages.at(-1).text, /2\. 《同名》/);
  assert.equal(await chat(group, 20002, '2'), false);
  assert.equal(await chat(group, 20001, '2'), true);
  assert.deepEqual(resolved.at(-1), { cid: 502, page: 1 });
  await chat(group, 20001, '唱个搜不到的歌', null, addressed);
  assert.match(messages.at(-1).text, /歌名或 B 站链接/);
  await chat(priv, 20002, `放首 https://www.bilibili.com/video/${bvid}?p=2`);
  assert.equal(uploads.at(-1).action, '/send_private_msg');
  assert.deepEqual(resolved.at(-1), { cid: 101, page: 2 });
  console.log('PASS 明确点歌直达 B 站，唯一同名或精确分 P 自动播放，歧义留给用户选择');

  await chat(group, 20001, '取歌 歌名');
  await chat(group, 20001, '取消');
  assert.equal(await chat(group, 20001, '1'), false);
  await chat(group, 20001, '取歌 歌名');
  now += 91000;
  assert.equal(await chat(group, 20001, '1'), false);
  assert.equal(await chat(group, 20001, '选歌 1'), true);
  assert.match(messages.at(-1).text, /没有待选/);
  permitted = false;
  assert.equal(await chat(group, 20001, '取歌 歌名'), false);
  permitted = true;
  await chat(group, 20001, '取歌 歌名');
  transport = 'failed';
  await chat(group, 20001, '1');
  assert.match(messages.at(-1).text, /1 下载/);
  transport = 'timeout';
  const before = uploads.length;
  await chat(group, 20001, '1 下载');
  assert.match(messages.at(-1).text, /暂未确认/);
  assert.equal(await chat(group, 20001, '1 下载'), false);
  assert.equal(uploads.length, before + 1);
  transport = 'ok';
  console.log('PASS 候选可取消和过期，投递超时只发一次');

  const agentInput = { key: group, token: 'fixture' };
  const search = await dispatch.handleAgent({ ...agentInput, action: 'search', query: bvid });
  assert.equal(search.ok, true);
  const play = { ...agentInput, action: 'play', selectionId: search.selectionId, index: 2 };
  assert.equal((await dispatch.handleAgent({ ...play, key: priv })).ok, false);
  assert.equal((await dispatch.handleAgent({ ...play, token: 'other' })).ok, false);
  assert.equal((await dispatch.handleAgent({ ...play, selectionId: 'other' })).ok, false);
  assert.equal((await dispatch.handleAgent(play)).sent, 'voice');
  assert.equal((await dispatch.handleAgent(play)).ok, false);
  assert.deepEqual(resolved.at(-1), { cid: 101, page: 2 });
  console.log('PASS 模型播放绑定同一会话令牌与候选');

  const pendingAgent = await dispatch.handleAgent({ ...agentInput, action: 'search', query: bvid });
  assert.equal(pendingAgent.ok, true);
  assert.equal(await chat(group, 20001, '取歌 歌名'), true);
  tokenFused = true;
  const beforeFused = uploads.length;
  assert.equal((await dispatch.handleAgent({ ...agentInput, action: 'search', query: bvid })).status, 403);
  assert.equal((await dispatch.handleAgent({ ...play, selectionId: pendingAgent.selectionId })).status, 403);
  assert.equal(uploads.length, beforeFused);
  assert.equal(await chat(group, 20001, '1 下载'), true);
  assert.equal(uploads.at(-1).action, '/upload_group_file');
  assert.equal(await chat(group, 20001, '取歌 歌名'), true);
  assert.match(messages.at(-1).text, /B 站取歌/);
  assert.equal(await chat(group, 20001, `唱个${lyric}`, null, addressed), true);
  assert.equal(uploads.length, beforeFused + 2);
  assert.deepEqual(resolved.at(-1), { cid: 402, page: 1 });
  permitted = false;
  assert.equal(await chat(group, 20001, '取歌 歌名'), false);
  assert.equal(uploads.length, beforeFused + 2);
  permitted = true;
  tokenFused = false;
  console.log('PASS Token 熔断后仍接受直接取歌和确认，模型调用及手动停用继续受限');

  const endpoint = new URL('http://localhost/api/socialV2/bili-music');
  async function request(headers, toolEnabled) {
    let response;
    await handleBiliRoute({ method: 'POST', headers }, null, endpoint, {
      sendJson(data, status = 200) { response = { data, status }; },
      readBody: async () => ({ ...agentInput, action: 'search', query: bvid }),
      agentTokenOk: (key, token) => key === group && token === 'fixture', v2SessionAllowed: () => true,
      v2ToolEnabled: flag => flag === 'biliMusic' && toolEnabled,
      readModels: { bili: {} }, commands: { bili: { music: dispatch.handleAgent } }
    });
    return response;
  }
  assert.equal(isAgentRouteAllowed(endpoint.pathname, 'GET'), false);
  assert.equal(isAgentRouteAllowed(endpoint.pathname, 'POST'), true);
  assert.equal((await request({}, true)).status, 403);
  assert.equal((await request({ 'x-agent-token': 'fixture' }, false)).status, 403);
  assert.equal((await request({ 'x-agent-token': 'fixture' }, true)).data.ok, true);
  console.log('PASS 桥接验证请求头令牌和取歌工具开关');

  const runtime = { sendToolAttemptedSessions: new Set(), sendToolSucceededSessions: new Set(), pendingSendToolCalls: new Map(), toolCallNames: new Map() };
  const eventHandler = createToolEventHandler({
    runtime, tools: { sanitizeToolArgs: JSON.stringify, appendToolLog() {}, isSendToolName: () => false },
    metrics: {}, social: { getSocialV2State: () => null }, lifecycle: {}
  });
  for (const action of ['search', 'play']) {
    eventHandler.handleToolCall({ sessionId: action, event: { data: { callId: action, name: 'mcp__snowluma__qq_bili_music', arguments: JSON.stringify({ action }) } } }, group);
    eventHandler.handleToolResult({ sessionId: action, event: { data: { message: { source: { callId: action }, content: [{ text: '{}' }] } } } }, group);
  }
  assert.deepEqual([...runtime.sendToolSucceededSessions], ['play']);
  console.log('PASS 仅播放登记为实际发送');

  if (ffmpeg) {
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=600:duration=1', '-c:a', 'aac', fixture], { windowsHide: true });
    const bytes = await fs.readFile(fixture);
    const requests = [];
    const audioOptions = {
      ffmpeg,
      resolveAudio: async (videoId, cid) => {
        assert.equal(videoId, bvid);
        assert.equal(cid, 100);
        return ['https://fake.bilivideo.com.attacker.invalid/a', 'https://fail.bilivideo.com/a', 'https://ok.bilivideo.cn/a'];
      },
      fetchImpl: async (url, init) => {
        assert.equal(init.redirect, 'manual');
        assert.equal(init.headers.cookie, undefined);
        requests.push(url.hostname);
        return new Response(bytes, { status: url.hostname.startsWith('ok.') ? 200 : 503 });
      }
    };
    const track = { ...video, ...video.pages[0] };
    let output;
    await assert.rejects(withMusicAudio(track, 'file', async ({ path: file }) => {
      output = file;
      assert.ok((await fs.stat(file)).size > 0);
      throw new Error('投递失败样本');
    }, audioOptions), /投递失败样本/);
    assert.deepEqual(requests, ['fail.bilivideo.com', 'ok.bilivideo.cn']);
    await assert.rejects(fs.stat(path.dirname(output)), { code: 'ENOENT' });
    console.log('PASS 限定音频 CDN，备用地址转封装并清理临时文件');

    async function measureNormalized(input, filter, mode) {
      const inputArgs = ['-f', 'lavfi', '-i', input, '-t', '6'];
      if (filter) inputArgs.push('-af', filter);
      const audio = execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...inputArgs,
        '-c:a', 'aac', '-movflags', '+empty_moov+frag_keyframe', '-f', 'mp4', 'pipe:1'], { windowsHide: true });
      return withMusicAudio(track, mode, ({ path: file }) => {
        const { status, stderr } = spawnSync(ffmpeg, ['-hide_banner', '-nostats', '-i', file,
          '-af', 'loudnorm=print_format=json', '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8' });
        assert.equal(status, 0, stderr);
        return JSON.parse(stderr.match(/\{\s*"input_i"[^{}]*\}/)[0]);
      }, {
        ffmpeg,
        resolveAudio: async () => ['https://ok.bilivideo.cn/a'],
        fetchImpl: async () => new Response(audio)
      });
    }

    const quiet = await measureNormalized('sine=frequency=600', 'volume=-12dB', 'voice');
    const loud = await measureNormalized('sine=frequency=600', 'volume=12dB', 'file');
    for (const report of [quiet, loud]) {
      assert.ok(Math.abs(Number(report.input_i) + 13.7) < 0.6, JSON.stringify(report));
      assert.ok(Number(report.input_tp) < -1, JSON.stringify(report));
    }
    const silence = await measureNormalized('anullsrc=r=48000:cl=mono', null, 'file');
    assert.equal(silence.input_i, '-inf');
    console.log('PASS 强弱音频归一到同一响度，静音保持静音');
  } else {
    console.log('SKIP 本机无 FFmpeg，跳过转封装检查');
  }
  console.log('✅ B 站取歌回归通过');
} finally {
  music.stop();
  await fs.rm(fixture, { force: true });
  await fs.rmdir(dir);
}
