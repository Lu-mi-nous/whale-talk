// 回归测试：项目系统资源实时监控采集器（src/system-resources.js）与概览路由接线。
//
// 覆盖两类断言：
// 1) 必须识别：bridge / DSH / MCP 服务 / SnowLuma / Qoder 网关 / 本地语音 / 项目直系子进程；
// 2) 必须排除：命令行偶含端口号的无关浏览器（如 msedgewebview2）、其他项目 node/python 进程；
// 3) CPU 差分、TTL 缓存、采样失败降级、历史窗口截断与 /api/console/system-resources 路由。
import {
  classifyProjectProcess,
  selectProjectProcesses,
  parseNvidiaGpuCsv,
  parseNvidiaComputeAppsCsv,
  createSystemResourceMonitor
} from '../src/system-resources.js';
import { createOverviewReadModel } from '../src/console/read-model/overview.js';
import { createConsoleRouter } from '../src/console/router.js';
import * as overviewRoutes from '../src/console/routes/00-overview.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const root = 'C:\\qq-bridge';
const snowlumaDir = 'C:\\qq-bridge\\SnowLuma';

console.log('── 1. 进程识别（必须命中 + 必须排除） ──');
{
  const selfHit = classifyProjectProcess({ pid: 1001, cmd: 'node.exe whatever' }, { selfPid: 1001, root, snowlumaDir });
  check('自身 PID 识别为 bridge', selfHit?.role === 'bridge');

  const dshHit = classifyProjectProcess(
    { pid: 2001, cmd: '"node" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" web --no-open' },
    { selfPid: 1001, root, snowlumaDir }
  );
  check('DSH 进程识别为 dsh', dshHit?.role === 'dsh');

  const mcpHit = classifyProjectProcess(
    { pid: 2002, cmd: '"C:\\Program Files\\nodejs\\node.exe" C:\\qq-bridge\\src\\mcp-snowluma-safe.js' },
    { selfPid: 1001, root, snowlumaDir }
  );
  check('MCP 服务识别为 mcp', mcpHit?.role === 'mcp' && /QQ/.test(mcpHit.service));

  const slHit = classifyProjectProcess(
    { pid: 2003, cmd: '"C:\\qq-bridge\\SnowLuma\\node.exe" "C:\\qq-bridge\\SnowLuma\\index.mjs"' },
    { selfPid: 1001, root, snowlumaDir }
  );
  check('SnowLuma 识别为 snowluma', slHit?.role === 'snowluma');

  const gwHit = classifyProjectProcess(
    { pid: 2004, cmd: '"python.exe" "C:\\qoder2api-hub\\qoder_proxy.py" --port 8790' },
    { selfPid: 1001, root, snowlumaDir }
  );
  check('Qoder 网关识别为 gateway', gwHit?.role === 'gateway');

  const ttsHit = classifyProjectProcess(
    { pid: 2005, cmd: 'python.exe D:\\GPT-SoVITS\\api_v2.py -a 127.0.0.1' },
    { selfPid: 1001, root, snowlumaDir }
  );
  check('本地语音引擎识别为 tts', ttsHit?.role === 'tts');

  // 必须排除：Windows Search WebView2 偶含句柄号 3080、无关项目 node/chrome
  const webview = classifyProjectProcess(
    { pid: 9001, cmd: '"msedgewebview2.exe" --type=utility --metrics-shmem-handle=3080,i,123' },
    { selfPid: 1001, root, snowlumaDir }
  );
  check('排除含 3080 句柄的无关 WebView2', webview === null);

  const otherNode = classifyProjectProcess(
    { pid: 9002, cmd: 'node.exe C:\\other-project\\server.js' },
    { selfPid: 1001, root, snowlumaDir }
  );
  check('排除其他目录的无关 node 进程', otherNode === null);

  // 父子进程树吸收：SnowLuma 子进程归属 snowluma，bridge 派生的 ffmpeg 归属 worker，无关 chrome 排除
  const tree = selectProjectProcesses([
    { pid: 1001, ppid: 50, name: 'node.exe', cmd: 'node.exe C:\\qq-bridge\\src\\bridge.js' },
    { pid: 1002, ppid: 1001, name: 'ffmpeg.exe', cmd: 'ffmpeg -i a.gif out.png' },
    { pid: 2003, ppid: 50, name: 'node.exe', cmd: 'C:\\qq-bridge\\SnowLuma\\node.exe C:\\qq-bridge\\SnowLuma\\index.mjs' },
    { pid: 2004, ppid: 2003, name: 'node.exe', cmd: 'node.exe worker-child' },
    { pid: 9003, ppid: 1, name: 'chrome.exe', cmd: 'chrome.exe --profile-directory=Default' }
  ], { selfPid: 1001, root, snowlumaDir });

  check('进程树吸收 bridge 子进程 ffmpeg 为 worker', tree.some((x) => x.proc.pid === 1002 && x.role === 'worker'));
  check('进程树吸收 SnowLuma 子进程为 snowluma', tree.some((x) => x.proc.pid === 2004 && x.role === 'snowluma'));
  check('进程树排除用户日常 chrome 进程', !tree.some((x) => x.proc.pid === 9003));
}

console.log('\n── 2. 实时采集、CPU 差分、缓存与降级 ──');
{
  let fakeNow = 100000;
  let cpuUser = 100000; // microseconds
  let hostIdle = 1000;
  let hostUser = 200;
  let sampleCalls = 0;
  let dshCpuSec = 10;

  const mockOs = {
    cpus: () => [
      { model: 'MockCPU', times: { user: hostUser, nice: 0, sys: 100, idle: hostIdle, irq: 0 } },
      { model: 'MockCPU', times: { user: hostUser, nice: 0, sys: 100, idle: hostIdle, irq: 0 } }
    ],
    totalmem: () => 16 * 1024 ** 3,
    freemem: () => 8 * 1024 ** 3,
    uptime: () => 36000
  };
  const mockProc = {
    pid: 1001,
    platform: 'win32',
    uptime: () => 7200,
    memoryUsage: () => ({ rss: 200 * 1024 ** 2, heapUsed: 80 * 1024 ** 2, heapTotal: 120 * 1024 ** 2, external: 10 * 1024 ** 2 }),
    cpuUsage: () => ({ user: cpuUser, system: 0 })
  };

  const monitor = createSystemResourceMonitor({
    root,
    cfg: { snowluma: { homeDir: snowlumaDir } },
    now: () => fakeNow,
    osMod: mockOs,
    proc: mockProc,
    processCacheTtlMs: 3000,
    historyLimit: 3,
    sampleGpu: async () => ({
      ok: true,
      gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4070 Laptop GPU', utilPct: 24, memUtilPct: 12, vramUsedBytes: 2048 * 1024 * 1024, vramTotalBytes: 8192 * 1024 * 1024, vramPct: 25, temperatureC: 58, powerDrawW: 35.2 }],
      apps: [{ pid: 2001, processName: 'python.exe', vramBytes: 1500 * 1024 * 1024 }]
    }),
    sampleProcesses: async () => {
      sampleCalls++;
      return {
        ok: true,
        items: [
          { pid: 1001, ppid: 1, name: 'node.exe', rssBytes: 190 * 1024 ** 2, cpuSec: 5, startedAtMs: fakeNow - 7200000, cmd: 'node src/bridge.js' },
          { pid: 2001, ppid: 1, name: 'node.exe', rssBytes: 500 * 1024 ** 2, cpuSec: dshCpuSec, startedAtMs: fakeNow - 3600000, cmd: 'node @deepseek-ai/dsh/lib/bin.js web' }
        ]
      };
    }
  });

  const s1 = await monitor.snapshot();
  check('首次快照聚合 bridge + dsh 总内存', s1.ok && s1.project.processCount === 2 && s1.project.totalMemoryBytes === 700 * 1024 ** 2);
  check('宿主机内存口径正确', s1.host.cpuCores === 2 && s1.host.memPct === 50);
  check('GPU 与显存指标汇总并关联项目进程', s1.gpu.available === true && s1.gpu.utilPct === 24 && s1.gpu.vramPct === 25
    && s1.gpu.projectGpuProcessCount === 1 && s1.gpu.projectVramBytes === 1500 * 1024 * 1024
    && s1.project.processes.find((p) => p.pid === 2001)?.gpuActive === true
    && s1.history[0].gpuUtilPct === 24 && s1.history[0].vramPct === 25);

  // TTL 内再次请求复用进程缓存
  fakeNow += 1000;
  await monitor.snapshot();
  check('TTL 内复用进程快照不重复采样', sampleCalls === 1);

  // 超过 TTL 后刷新：
  // - DSH 进程距上次进程采样 4s（4s * 2核 = 8核秒），涨 0.8s → 10%；
  // - bridge 距上次快照（101000ms）为 3s（3s * 2核 = 6核秒），涨 400ms → 6.7%
  fakeNow += 3000;
  dshCpuSec += 0.8;
  cpuUser += 400000; // 400ms
  hostUser += 200;
  hostIdle += 600;
  const s2 = await monitor.snapshot();
  const dshRow = s2.project.processes.find((p) => p.pid === 2001);
  check('二次采样正确计算 DSH 进程 CPU%', sampleCalls === 2 && dshRow?.cpuPct === 10, String(dshRow?.cpuPct));
  check('二次采样正确计算 bridge CPU%', s2.bridge.cpuPct === 6.7, String(s2.bridge.cpuPct));
  check('项目总 CPU 为各进程之和', s2.project.totalCpuPct === 16.7, String(s2.project.totalCpuPct));
  check('按角色汇总内存占比之和约 100%', s2.project.byRole.length === 2 && Math.abs(s2.project.byRole.reduce((a, b) => a + b.sharePct, 0) - 100) <= 0.2);

  // 传入更短 intervalMs（如 1000ms）时动态收窄 TTL，不再被默认 3s 卡住
  fakeNow += 1000;
  const beforeShort = sampleCalls;
  await monitor.snapshot({ intervalMs: 1000 });
  check('自定义 intervalMs=1000 动态收窄进程缓存 TTL', sampleCalls === beforeShort + 1);

  // 历史窗口上限截断
  fakeNow += 4000;
  await monitor.snapshot();
  fakeNow += 4000;
  const s4 = await monitor.snapshot();
  check('历史环形缓冲遵守 historyLimit', s4.history.length === 3, String(s4.history.length));
  monitor.dispose();

  // 采样失败自动降级：仍保底返回当前 bridge 进程，且无 nvidia-smi 时缓存降级不再反复尝试
  let missingGpuCalls = 0;
  const fallbackMon = createSystemResourceMonitor({
    root,
    now: () => fakeNow,
    osMod: mockOs,
    proc: mockProc,
    sampleGpu: async () => { missingGpuCalls++; return { ok: false, notFound: true, error: 'ENOENT', gpus: [], apps: [] }; },
    sampleProcesses: async () => ({ ok: false, error: 'timeout', items: [] })
  });
  const sf = await fallbackMon.snapshot();
  fakeNow += 5000;
  await fallbackMon.snapshot();
  check('进程采样失败时降级保底返回 bridge', sf.ok && sf.project.processTreeAvailable === false
    && sf.project.processCount === 1 && sf.project.processes[0].pid === 1001);
  check('无 nvidia-smi 时优雅降级且缓存不再重复调用', sf.gpu.available === false && missingGpuCalls === 1);
  fallbackMon.dispose();

  // NVIDIA CSV 解析（含 Windows WDDM [N/A] 字段）
  const parsedGpus = parseNvidiaGpuCsv('0, NVIDIA GeForce RTX 4070 Laptop GPU, 18, 5, 2048, 8192, 61.5, 42.3\n');
  check('parseNvidiaGpuCsv 正确解析利用率/显存/温度/功耗', parsedGpus.length === 1
    && parsedGpus[0].utilPct === 18 && parsedGpus[0].vramPct === 25
    && parsedGpus[0].temperatureC === 61.5 && parsedGpus[0].powerDrawW === 42.3);
  const parsedApps = parseNvidiaComputeAppsCsv('1234, python.exe, 1024\n5678, QQ.exe, [N/A]\n');
  check('parseNvidiaComputeAppsCsv 正确解析精确显存与 WDDM N/A', parsedApps.length === 2
    && parsedApps[0].vramBytes === 1024 * 1024 * 1024 && parsedApps[1].vramBytes === null);
}

console.log('\n── 3. 概览读模型与路由接线 ──');
{
  const router = createConsoleRouter();
  overviewRoutes.register(router, {});
  const overview = createOverviewReadModel({
    root,
    systemResourceMonitor: {
      snapshot: async () => ({ ok: true, at: 123, project: { processCount: 5 } })
    }
  });
  let sent = null;
  const handled = await router.handle(
    { method: 'GET', headers: {} },
    { writeHead() {}, end() {} },
    new URL('http://127.0.0.1/api/console/system-resources'),
    {
      sendJson: (body, status = 200) => { sent = { body, status }; },
      readModels: { overview }
    }
  );
  check('GET /api/console/system-resources 已注册并正常返回', handled && sent?.status === 200 && sent.body.project.processCount === 5);
}

console.log(`\n✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
