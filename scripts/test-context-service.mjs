// R5-3 行为回归：上下文记忆与陪伴记忆运行态编排（src/context-service.js）
//
// 覆盖两类断言：
//   1. 必须放行：episode 生成（journal + recent 去重、长期记忆合并、检索命中与审计记录、空闲会话公平扫描）
//   2. 必须拦截：非法会话 key 拒绝、繁忙会话扫描让路（不抢占聊天网关）、共享记忆异常隔离不破坏主链路
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContextService } from '../src/context-service.js';
import {
  appendContextMessage,
  loadEpisodes,
  loadLongTermMemory,
  readRecallAudit,
  readBacklogHistory
} from '../src/context-memory.js';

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-context-service-'));
try {
  const baseTime = 1_760_000_000_000;
  let nowVal = baseTime + 60 * 60 * 1000;
  let busyFlag = false;
  let fuseSwept = 0;
  const socialV2 = { conversations: new Map() };
  const state = { sessions: {} };
  const runtimeState = {
    context: { nameCache: { groups: new Map(), privates: new Map(), at: 0 } }
  };

  const cfg = {
    ownerQQ: '10001',
    allow: { private: ['10002'], groups: ['888001'] },
    deny: { private: [], groups: [] },
    socialV2: {
      contextMemory: {
        enabled: true,
        episodeEveryMessages: 5,
        episodeIdleMinMessages: 3,
        episodeIdleMs: 10 * 60 * 1000,
        sweepMaxPerRun: 4,
        sweepChunksPerKey: 2,
        sweepMaxEpisodesPerRun: 4
      }
    }
  };

  // 故意让共享记忆合并抛错，验证主链路故障隔离
  let sharedThrow = true;
  const sharedMemoryApi = {
    normalizeSharedMemoryConfig: (raw) => ({ enabled: true, ...raw }),
    mergeEpisodeToSharedMemory: () => {
      if (sharedThrow) throw new Error('simulated shared-memory failure');
      return { changed: true, people: 1, traits: 2 };
    }
  };

  let episodeCalls = 0;
  let disableDuringEpisode = false;
  const accounting = [];
  let mockGroupList = [{ group_id: 888001, group_name: '测试开发群' }];
  let mockGroupListShouldFail = false;
  const svc = createContextService({
    cfg,
    stateDir: tmp,
    state,
    socialV2,
    runtimeState,
    getBot: () => ({
      getGroupList: async () => {
        if (mockGroupListShouldFail) throw new Error('OneBot 暂不可用');
        return mockGroupList;
      },
      getFriendList: async () => [{ user_id: 10001, nickname: '管理员小明' }],
      getStrangerInfo: async (uid) => ({ user_id: uid, nickname: `陌生人_${uid}` })
    }),
    sharedMemoryApi,
    tokenFuse: { sweep: () => { fuseSwept += 1; } },
    getSocialV2State: (key) => {
      if (!socialV2.conversations.has(key)) {
        socialV2.conversations.set(key, { unread: [], recentMessages: [], lastIncomingAt: baseTime });
      }
      return socialV2.conversations.get(key);
    },
    isConversationBusyV2: () => busyFlag,
    isUsageDisabled: (key) => socialV2.conversations.get(key)?.usageDisabled === true,
    recordSummarizerUsage: (key, usage, source) => { accounting.push({ key, usage, source }); },
    createSummarizerFn: ({ onAttempt, systemPrompt }) => async (_prompt, meta) => {
      onAttempt({ input: 20, status: 'ok' }, meta);
      if (!systemPrompt && disableDuringEpisode) {
        episodeCalls++;
        socialV2.conversations.get(meta.key).usageDisabled = true;
        return 'interrupted-invalid-response';
      }
      if (systemPrompt || ++episodeCalls === 1) return 'invalid response';
      return JSON.stringify({
        summary: '群友讨论了 Rust 编译器优化与周末火锅聚餐计划',
        topics: ['Rust 编译器', '周末火锅'],
        people: [{ id: '20001', name: '阿哲', note: '喜欢写 Rust 宏' }],
        facts: [{ subject: '阿哲', predicate: '聚餐约定', object: '周六晚七点重庆火锅', confidence: 0.9 }],
        threads: [{ title: '谁负责订包间', status: 'open', nextAction: '周五前确认人数' }]
      });
    },
    sleep: async () => {},
    now: () => nowVal
  });

  // 1. 非法会话 key 必须拦截
  const badKeyRes = await svc.makeEpisodeNow('../evil');
  check('必须拦截：非法会话 key 拒绝生成 episode', badKeyRes.ok === false && badKeyRes.error === 'key 非法');

  // 2. 写入 journal 消息并验证 makeEpisodeNow + 共享记忆异常隔离 + 长期记忆合并
  const key = 'group:888001';
  const conv = {
    unread: [],
    recentMessages: [],
    lastIncomingAt: baseTime + 5000
  };
  socialV2.conversations.set(key, conv);
  for (let i = 1; i <= 6; i += 1) {
    const msg = {
      seq: i,
      messageId: `m-${i}`,
      sender: i % 2 ? '阿哲' : '小琳',
      userId: i % 2 ? '20001' : '20002',
      text: i === 3 ? '我们周六去吃重庆火锅吧，顺便聊聊 Rust 编译器优化' : `测试讨论消息第 ${i} 条`,
      plain: i === 3 ? '我们周六去吃重庆火锅吧，顺便聊聊 Rust 编译器优化' : `测试讨论消息第 ${i} 条`,
      time: baseTime + i * 1000
    };
    appendContextMessage(tmp, key, msg);
    // 故意在 recentMessages 放重复项，验证去重不会翻倍计数
    if (i >= 4) conv.recentMessages.push({ ...msg });
  }

  // 3. 繁忙让路测试：有会话繁忙时 contextSweep 必须整体让路，但 tokenFuse.sweep 仍要执行
  busyFlag = true;
  const busyRes = await svc.contextSweep();
  check('必须拦截：会话繁忙时 contextSweep 让路不抢网关，但仍执行 tokenFuse.sweep',
    busyRes?.skipped === 'busy' && fuseSwept === 1 && loadEpisodes(tmp, key, 10).length === 0);

  // 4. 空闲后 contextSweep 自动生成 episode、即使共享记忆抛错也不中断长期记忆和积压快照
  busyFlag = false;
  const sweepRes = await svc.contextSweep();
  const eps = loadEpisodes(tmp, key, 10);
  const lt = loadLongTermMemory(tmp, key);
  const backlog = readBacklogHistory(tmp, 10);
  check('必须放行：空闲后 contextSweep 成功生成 episode（共享记忆异常被隔离）',
    sweepRes?.made === 1 && eps.length === 1 && eps[0].messageCount === 6, JSON.stringify(sweepRes));
  check('长期记忆自动合并人物与事实',
    Object.keys(lt?.people || {}).length >= 1 && Object.keys(lt?.facts || {}).length >= 1,
    JSON.stringify(lt));
  check('扫描后写入积压快照历史', backlog.length === 1 && backlog[0].episodes === 1);
  const companion = await svc.companionMemory.ingestTurn({ key, messages: conv.recentMessages });
  check('真实编排为短窗口重试和陪伴抽取分别传递来源和结果',
    companion?.ok === false && accounting.every((e) => e.key === key)
    && accounting.map((e) => `${e.source}/${e.usage.status}`).join()
      === 'episode/ok,episode/invalid-output,episode/ok,companion/ok,companion/invalid-output');

  // 5. buildRecallLineV2 检索命中历史消息并记录指标与审计
  conv.unread = [{ seq: 99, sender: '小琳', text: '周六吃重庆火锅和 Rust 编译器的事谁订包间？', time: nowVal }];
  const recallLine = svc.buildRecallLineV2(key, conv);
  const metrics = svc.contextMetrics.get(key);
  const audits = readRecallAudit(tmp, key, 5);
  check('buildRecallLineV2 命中历史上下文并记录指标/审计',
    recallLine.includes('火锅') && metrics?.recallCalls === 1 && metrics?.recallHitCalls === 1 && audits.length === 1);

  // 6. 名称缓存刷新（群名 + 好友 + 非好友陌生人回退 + 退群后保留原群名并标「已退出」）
  await svc.refreshContextNames(true);
  check('refreshContextNames 解析群名、好友与非好友陌生人昵称',
    svc.contextDisplayName('group:888001') === '测试开发群'
    && svc.contextDisplayName('private:10001') === '管理员小明'
    && svc.contextDisplayName('private:10002') === '陌生人_10002');

  const persistedPath = path.join(tmp, 'group-names.json');
  check('在群群名已持久化到 group-names.json', fs.existsSync(persistedPath)
    && JSON.parse(fs.readFileSync(persistedPath, 'utf8')).groups?.['888001']?.name === '测试开发群');

  mockGroupList = [{ group_id: 888002, group_name: '仍在群里' }];
  await svc.refreshContextNames(true);
  check('退群后移出在群缓存，contextDisplayName 显示「原群名（已退出）」',
    !runtimeState.context.nameCache.groups.has('888001')
    && svc.contextDisplayName('group:888001') === '测试开发群（已退出）'
    && svc.contextDisplayName('group:888002') === '仍在群里');

  mockGroupListShouldFail = true;
  await svc.refreshContextNames(true);
  check('getGroupList 临时失败时保留旧在群集合，不误标在群会话为已退出',
    svc.contextDisplayName('group:888002') === '仍在群里'
    && svc.contextDisplayName('group:888001') === '测试开发群（已退出）');
  mockGroupListShouldFail = false;

  const coldState = {
    context: {
      nameCache: { groups: new Map(), historicalGroups: new Map(), groupListLoaded: false, privates: new Map(), at: 0 }
    }
  };
  const coldSvc = createContextService({
    cfg: { ownerQQ: '10001', allow: { private: [] }, socialV2: {} },
    stateDir: tmp,
    state,
    socialV2,
    runtimeState: coldState,
    getBot: () => ({
      getGroupList: async () => [{ group_id: 888002, group_name: '仍在群里' }],
      getFriendList: async () => []
    }),
    sharedMemoryApi
  });
  check('重启冷启动未拉群列表前先回退原群名（不误标已退出），拉完后准确标已退出',
    coldSvc.contextDisplayName('group:888001') === '测试开发群'
    && (await coldSvc.refreshContextNames(true), coldSvc.contextDisplayName('group:888001') === '测试开发群（已退出）'));

  for (let i = 7; i <= 13; i += 1) {
    appendContextMessage(tmp, key, {
      seq: i, messageId: `m-${i}`, sender: '阿哲', userId: '20001',
      text: `后台摘要回归消息 ${i}`, time: baseTime + i * 1000
    });
  }
  conv.usageDisabled = true;
  const accountingBeforeStop = accounting.length;
  const stoppedSweep = await svc.contextSweep();
  const stoppedEpisode = await svc.makeEpisodeNow(key, { force: true });
  check('停用会话有积压时，自动扫描和直接后台摘要都不请求模型',
    stoppedSweep.made === 0 && stoppedSweep.keys.length === 0
    && stoppedEpisode.skipped === 'usage-disabled' && accounting.length === accountingBeforeStop);

  conv.usageDisabled = false;
  disableDuringEpisode = true;
  const interrupted = await svc.makeEpisodeNow(key);
  check('摘要请求途中停用会话，禁止自动重试和写入摘要',
    interrupted.skipped === 'usage-disabled' && accounting.length === accountingBeforeStop + 1
    && loadEpisodes(tmp, key, 10).length === eps.length);
  disableDuringEpisode = false;
  const manual = await svc.makeEpisodeNow(key, { manual: true });
  check('控制台明确的手动摘要可以在停用会话执行', manual.ok && accounting.length === accountingBeforeStop + 2);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
