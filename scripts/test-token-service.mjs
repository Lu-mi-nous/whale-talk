// R3-8 Token 服务：摘要器记账、聚合刷新与任务注册。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTokenService,
  mergeTokenUsage,
  summarizeMemoryUsage,
  summarizeSlangUsage,
  summarizeTokenSources
} from '../src/token-service.js';
import { createTokenReadModel } from '../src/console/read-model/token.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-token-service-'));
const file = path.join(tmp, 'token-usage.json');
const sessionsRoot = path.join(tmp, 'sessions');
fs.mkdirSync(path.join(sessionsRoot, '--E-qq-bridge-state-agents--'), { recursive: true });
const readJsonSafe = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const atomicWriteJson = (f, obj) => fs.writeFileSync(f, JSON.stringify(obj, null, 2));

function makeService(overrides = {}) {
  const tasks = [];
  const contextMetrics = new Map();
  const taskService = {
    define: (name, opts) => tasks.push({ name, opts }),
    start: () => {}
  };
  const service = createTokenService({
    file,
    sessionHistory: { mapping: () => ({ s1: 'group:1' }) },
    state: { sessions: { 'group:1': 's1' } },
    contextMetrics,
    appendActivity: () => {},
    taskService,
    readJsonSafe,
    atomicWriteJson,
    aggregateFn: () => ({
      days: { '2026-10-26': { input: 100, output: 10, cacheRead: 900, calls: 2 } },
      models: { m: { input: 100, output: 10, cacheRead: 900, calls: 2 } },
      dayModels: {},
      sessions: {},
      turns: 2,
      calls: 2,
      files: 1,
      cache: {},
      scanned: 1,
      reused: 0
    }),
    sessionsRoot,
    now: () => Date.parse('2026-10-26T02:00:00Z'),
    log: () => {},
    ...overrides
  });
  return { service, tasks, contextMetrics };
}

try {
  console.log('── 1. 摘要器记账 ──');
  {
    const { service, contextMetrics } = makeService();
    service.recordSummarizerUsage('group:1', { input: 20, output: 5, cacheRead: 30 });
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    check('写入 summarizer 桶', disk.summarizer['group:1'].input === 20 && disk.summarizer['group:1'].calls === 1);
    check('写入按日明细', disk.summarizer['group:1'].days['2026-10-26'].input === 20);
    check('更新 contextMetrics', contextMetrics.get('group:1')?.lastSummaryTokens === 25);
  }

  console.log('\n── 1b. 记忆用量分项 ──');
  {
    let at = Date.parse('2026-10-26T15:59:00Z');
    const { service } = makeService({ now: () => at });
    service.recordSummarizerUsage('group:1', { input: 4, cacheRead: 9, output: 2, elapsedMs: 12 }, 'episode');
    service.recordSummarizerUsage('group:1', { status: 'invalid-output' }, 'episode');
    service.recordSummarizerUsage('group:1', { input: 8, cacheRead: 10, output: 3, elapsedMs: 14 }, 'episode');
    service.recordSummarizerUsage('private:2', { status: 'gateway-error', hasUsage: false, elapsedMs: 30 }, 'companion');
    at += 120_000;
    service.recordSummarizerUsage('group:1', { input: 7, cacheRead: 3, output: 1, elapsedMs: 9 }, 'companion');

    const disk = service.load();
    const before = summarizeMemoryUsage(disk.summarizer, '2026-10-26');
    const after = summarizeMemoryUsage(disk.summarizer, '2026-10-27');
    const total = summarizeMemoryUsage(disk.summarizer);
    check('按来源与会话累计 token、耗时和解析失败', before.perKey['group:1']?.episode?.calls === 2
      && before.bySource.episode.input === 12 && before.bySource.episode.elapsedMs === 26
      && before.bySource.episode.invalidOutputs === 1 && before.bySource.episode.gatewayFailures === 0);
    check('网关失败单独记一次且标明缺 usage', before.bySource.companion.calls === 1
      && before.bySource.companion.gatewayFailures === 1 && before.bySource.companion.missingUsage === 1
      && before.bySource.companion.elapsedMs === 30);
    check('按上海时区日切并保留累计分项', after.bySource.companion.input === 7
      && !after.bySource.episode && total.bySource.companion.calls === 2);
    check('旧账本累计拓展且未重复计入失败', disk.summarizer['group:1'].calls === 4
      && disk.summarizer['group:1'].input === 39 && disk.summarizer['private:2'].calls === 0);
  }

  console.log('\n── 1c. 黑话采集用量 ──');
  {
    const { service, contextMetrics } = makeService();
    service.recordSummarizerUsage('group:1', { input: 110, cacheRead: 40, output: 15, hasUsage: true, elapsedMs: 220 }, 'slang');
    service.recordSummarizerUsage('group:1', { status: 'invalid-output' }, 'slang');
    service.recordSummarizerUsage('group:1', { status: 'gateway-error', hasUsage: false }, 'slang');
    const disk = service.load();
    const view = createTokenReadModel({ loadTokenUsage: service.load });
    const stats = view.usageView('2026-10-26').body.slangUsage;
    check('按日显示黑话采集调用、输入、输出与缓存', stats.input === 110 && stats.cacheRead === 40
      && stats.output === 15 && stats.totalTokens === 165 && stats.calls === 2
      && stats.invalidOutputs === 1 && stats.gatewayFailures === 1);
    check('黑话用量与聊天、摘要熔断各自记账', view.usageView('2026-10-25').body.slangUsage.calls === 0
      && disk.summarizer['group:1'].input === 39 && !contextMetrics.has('group:1')
      && !summarizeMemoryUsage(disk.summarizer).bySource.slang);
  }

  console.log('\n── 1d. 插件用量实时记账（x-posts / 自定义插件 / decision-gate）──');
  {
    const { service } = makeService();
    service.recordPluginUsage('x-posts', {
      input: 320, cacheRead: 80, output: 60, reasoning: 10,
      model: 'DeepSeek-Flash', hasUsage: true, status: 'ok', elapsedMs: 140
    }, { label: 'X 帖子翻译' });
    service.recordPluginUsage('x-posts', {
      input: 0, cacheRead: 0, output: 0,
      model: 'DeepSeek-Flash', hasUsage: false, status: 'gateway-error', elapsedMs: 50
    }, { label: 'X 帖子翻译' });
    service.recordPluginUsage('decision-gate', {
      input: 90, cacheRead: 0, output: 0,
      model: 'gemini-decision-1', hasUsage: true, status: 'ok', elapsedMs: 35
    }, { label: '唤醒预判（Decisions）', category: 'background' });

    const disk = service.load();
    check('写入 plugins 桶与按日/按模型明细', disk.plugins['x-posts']?.input === 320
      && disk.plugins['x-posts']?.cacheRead === 80
      && disk.plugins['x-posts']?.output === 60
      && disk.plugins['x-posts']?.calls === 2
      && disk.plugins['x-posts']?.gatewayFailures === 1
      && disk.plugins['x-posts']?.models?.['DeepSeek-Flash']?.input === 320
      && disk.plugins['x-posts']?.days?.['2026-10-26']?.output === 60);
    check('支持后台分类插件记账', disk.plugins['decision-gate']?.category === 'background'
      && disk.plugins['decision-gate']?.input === 90);
  }

  console.log('\n── 2. 聚合刷新（含 state-slang-agent 插件 DSH 工作区）──');
  {
    fs.mkdirSync(path.join(sessionsRoot, '--E-qq-bridge-state-slang-agent--'), { recursive: true });
    const seenRoots = [];
    const { service } = makeService({
      aggregateFn: (roots) => {
        seenRoots.push(roots.map((r) => path.basename(r)));
        if (roots.some((r) => r.includes('state-slang-agent'))) {
          return {
            days: { '2026-10-26': { input: 500, output: 50, cacheRead: 1500, reasoning: 0, calls: 4 } },
            models: { 'DeepSeek-Flash': { input: 500, output: 50, cacheRead: 1500, reasoning: 0, calls: 4 } },
            dayModels: { '2026-10-26': { 'DeepSeek-Flash': { input: 500, output: 50, cacheRead: 1500, reasoning: 0, calls: 4 } } },
            sessions: { 'slang-s1': { input: 500, cacheRead: 1500, output: 50, calls: 4, key: null } },
            turns: 3, calls: 4, files: 2, cache: { '/slang/f1': { mtimeMs: 1, size: 1 } }, scanned: 2, reused: 0
          };
        }
        return {
          days: { '2026-10-26': { input: 100, output: 10, cacheRead: 900, reasoning: 0, calls: 2 } },
          models: { m: { input: 100, output: 10, cacheRead: 900, reasoning: 0, calls: 2 } },
          dayModels: { '2026-10-26': { m: { input: 100, output: 10, cacheRead: 900, reasoning: 0, calls: 2 } } },
          sessions: {},
          turns: 2, calls: 2, files: 1, cache: { '/main/f1': { mtimeMs: 1, size: 1 } }, scanned: 1, reused: 0
        };
      }
    });
    const out = await service.refresh({ force: true });
    check('刷新写入今日数据', out.days['2026-10-26'].input === 100);
    check('刷新扫描 state-slang-agent 并写入 dshPlugins（不污染主 sessions）',
      seenRoots.length === 2
      && out.dshPlugins?.['slang-research']?.days?.['2026-10-26']?.input === 500
      && !out.sessions['slang-s1']
      && !!out.cache['/slang/f1'] && !!out.cache['/main/f1']);
    check('刷新保留 summarizer 与 plugins', !!out.summarizer && out.plugins?.['x-posts']?.input === 320);
    check('刷新保留按来源的历史与日期桶', summarizeMemoryUsage(out.summarizer).bySource.episode?.invalidOutputs === 1
      && summarizeMemoryUsage(out.summarizer, '2026-10-27').bySource.companion?.input === 7);
    check('刷新保留黑话采集用量', summarizeSlangUsage(out.summarizer, '2026-10-26').input === 110);
    check('刷新写入文件', JSON.parse(fs.readFileSync(file, 'utf8')).days['2026-10-26'].output === 10);
    check('get 返回缓存', service.get()?.updatedAt === Date.parse('2026-10-26T02:00:00Z'));

    const srcAll = summarizeTokenSources(out, '');
    const srcDay = summarizeTokenSources(out, '2026-10-26');
    const merged = mergeTokenUsage(out);
    check('summarizeTokenSources 按来源非重叠汇总',
      srcAll.main.totalTokens === 1010
      && srcAll.plugins.totalTokens === (2050 + 460 + 165)
      && srcAll.items.some((x) => x.id === 'slang-research' && x.totalTokens === 2050)
      && srcAll.items.some((x) => x.id === 'x-posts' && x.totalTokens === 460)
      && srcAll.items.some((x) => x.id === 'slang-extract' && x.totalTokens === 165)
      && srcAll.items.some((x) => x.id === 'decision-gate' && x.totalTokens === 90)
      && srcAll.total.totalTokens === srcAll.main.totalTokens + srcAll.plugins.totalTokens + srcAll.background.totalTokens);
    check('summarizeTokenSources 支持按日过滤',
      srcDay.plugins.totalTokens === (2050 + 460 + 165)
      && summarizeTokenSources(out, '2026-10-27').plugins.totalTokens === 0
      && summarizeTokenSources(out, '2026-10-27').background.totalTokens === 11);
    check('mergeTokenUsage 合并按日/按模型/文件与调用数',
      merged.merged === true
      && merged.files === 3
      && merged.turns === 5
      && merged.models['DeepSeek-Flash']?.input === 820
      && merged.models['gemini-decision-1']?.input === 90
      && merged.days['2026-10-26']?.input === (100 + 500 + 320 + 90 + 110 + 32));
  }

  console.log('\n── 3. 定时任务注册 ──');
  {
    const { service, tasks } = makeService();
    service.startScheduler();
    check('注册首次任务', tasks.some((t) => t.name === 'tokenUsageFirst' && t.opts.kind === 'timeout'));
    check('注册每小时任务', tasks.some((t) => t.name === 'tokenUsage' && t.opts.everyMs === 3600000));
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
