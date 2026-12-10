// 项目系统资源实时监控采集器（供控制台主页监控面板使用）。
//
// 指标口径：
// - bridge（当前桥接 Node 进程）：process.memoryUsage()、process.cpuUsage()、事件循环延迟（p95 / mean）、运行时长；
// - host（宿主机）：os.cpus() 差分 CPU%、os.totalmem() / os.freemem()；
// - project（项目进程树）：仅统计确属本项目的进程（qq-bridge / DSH / MCP 服务 / SnowLuma / Qoder 网关 / 本地语音 / 项目直系子任务），
//   避免误把系统无关的浏览器或 WebView 算进项目开销。
//
// 性能保护：
// - 按需采样（仅当控制台页面请求时刷新），带 TTL 缓存与并发去重，不常驻后台轮询；
// - 进程表查询失败或超时时自动降级为仅统计当前桥接进程，绝不阻塞或抛错。
import os from 'node:os';
import { execFile } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export const ROLE_META = {
  dsh: { id: 'dsh', label: 'DSH AI 中枢', color: '#6366f1', order: 1 },
  bridge: { id: 'bridge', label: '桥接主进程', color: '#0ea5e9', order: 2 },
  snowluma: { id: 'snowluma', label: 'SnowLuma QQ', color: '#10b981', order: 3 },
  mcp: { id: 'mcp', label: 'MCP 工具服务', color: '#f59e0b', order: 4 },
  gateway: { id: 'gateway', label: '模型网关', color: '#ec4899', order: 5 },
  tts: { id: 'tts', label: '本地语音引擎', color: '#8b5cf6', order: 6 },
  worker: { id: 'worker', label: '项目子任务', color: '#64748b', order: 7 }
};

const CHILD_WORKER_NAMES = new Set([
  'node.exe', 'node',
  'python.exe', 'pythonw.exe', 'python', 'python3',
  'ffmpeg.exe', 'ffmpeg',
  'ffprobe.exe', 'ffprobe',
  'upscayl-bin.exe', 'upscayl-bin',
  'chrome.exe', 'msedge.exe', 'chromium'
]);

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function clampPct(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, round1(n)));
}

function normalizeSlash(str) {
  return String(str ?? '').replace(/\\/g, '/').toLowerCase();
}

/** 识别单个 OS 进程是否直接属于本项目，返回 { role, service } 或 null。 */
export function classifyProjectProcess(proc, { selfPid = process.pid, root = '', snowlumaDir = '' } = {}) {
  if (!proc || typeof proc !== 'object') return null;
  const pid = Number(proc.pid);
  if (Number.isFinite(pid) && pid === selfPid) {
    return { role: 'bridge', service: 'qq-bridge 主进程' };
  }
  const cmdRaw = String(proc.cmd ?? '');
  const cmd = normalizeSlash(cmdRaw);
  if (!cmd) return null;

  // MCP 子服务（由 DSH 拉起的本仓库 MCP 脚本）
  const mcpMatch = cmd.match(/(?:^|[\s"'/])(mcp-[a-z0-9_-]+\.m?js)(?:[\s"']|$)/i);
  if (mcpMatch) {
    const file = mcpMatch[1];
    const labelMap = {
      'mcp-snowluma-safe.js': 'MCP · QQ 工具服务',
      'mcp-web-search-safe.js': 'MCP · 联网搜索服务',
      'mcp-host-server.js': 'MCP · 宿主插件服务'
    };
    return { role: 'mcp', service: labelMap[file] || `MCP · ${file}` };
  }

  // qq-bridge 自身（例如重启过渡期的另一实例）
  const rootNorm = normalizeSlash(root).replace(/\/+$/, '');
  if (/src\/bridge\.js(?:[\s"']|$)/.test(cmd) && (!rootNorm || cmd.includes(rootNorm))) {
    return { role: 'bridge', service: 'qq-bridge 桥接进程' };
  }

  // DSH (DeepSeek Harness)
  if (/@deepseek-ai\/dsh/.test(cmd) || /(?:^|[\s"'/])dsh(?:\.cmd|\.js)?["']?\s+web\b/.test(cmd)) {
    return { role: 'dsh', service: 'DSH AI 中枢' };
  }

  // SnowLuma（QQ OneBot 接入端）
  const slNorm = normalizeSlash(snowlumaDir).replace(/\/+$/, '');
  if ((slNorm && cmd.includes(slNorm)) || /(?:^|[\s"'/])snowluma\/index\.m?js/.test(cmd) || /snowluma\/node\.exe/.test(cmd)) {
    return { role: 'snowluma', service: 'SnowLuma QQ 接入' };
  }

  // 本地模型网关（Qoder 代理）
  if (/qoder_proxy\.py|qoder2api/.test(cmd)) {
    return { role: 'gateway', service: 'Qoder 模型网关' };
  }

  // 本地语音引擎（GPT-SoVITS / CosyVoice3 / faster-whisper ASR）
  if (/gpt-sovits|cosyvoice|api_v2\.py|faster-whisper|asr[_-]?server|whisper/.test(cmd)) {
    const isCosy = /cosyvoice/.test(cmd);
    const isAsr = /whisper|asr/.test(cmd) && !isCosy && !/sovits/.test(cmd);
    return { role: 'tts', service: isCosy ? 'CosyVoice3 语音引擎' : (isAsr ? 'ASR 语音转写引擎' : 'GPT-SoVITS 语音引擎') };
  }

  return null;
}

/** 根据直接命中结果与父子关系筛选整个项目进程树（避免误算无关进程）。 */
export function selectProjectProcesses(rawList, opts = {}) {
  const list = Array.isArray(rawList) ? rawList : [];
  const byPid = new Map();
  const matched = new Map(); // pid -> { proc, role, service }

  for (const p of list) {
    const pid = Number(p?.pid);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    byPid.set(pid, p);
    const hit = classifyProjectProcess(p, opts);
    if (hit) matched.set(pid, { proc: p, ...hit });
  }

  // 第二轮：吸收属于项目进程树的直系/多级子进程（如 SnowLuma 工作进程、ffmpeg/upscayl/无头浏览器）
  let changed = true;
  let guard = 0;
  while (changed && guard < 4) {
    changed = false;
    guard++;
    for (const p of list) {
      const pid = Number(p?.pid);
      const ppid = Number(p?.ppid);
      if (!Number.isFinite(pid) || matched.has(pid)) continue;
      const parentHit = matched.get(ppid);
      if (!parentHit) continue;
      const nameLower = String(p.name ?? '').toLowerCase();
      if (!CHILD_WORKER_NAMES.has(nameLower)) continue;
      const role = parentHit.role === 'snowluma'
        ? 'snowluma'
        : parentHit.role === 'tts'
          ? 'tts'
          : 'worker';
      const service = role === 'snowluma'
        ? 'SnowLuma 子进程'
        : role === 'tts'
          ? '本地语音子进程'
          : `${p.name || 'worker'}（${ROLE_META[parentHit.role]?.label || parentHit.role}子进程）`;
      matched.set(pid, { proc: p, role, service });
      changed = true;
    }
  }

  return [...matched.values()];
}

function parseWindowsCreationDate(val) {
  if (!val) return 0;
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const s = String(val);
  // PowerShell JSON Date: "/Date(1796560000000)/"
  const m = s.match(/\/Date\((\d+)\)\//);
  if (m) return Number(m[1]) || 0;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

/** Windows WQL 进程快照采集（仅拉取相关可执行文件名，单次约 400~650ms，不阻塞主循环）。 */
export function sampleWindowsProcesses(timeoutMs = 3500) {
  const psScript = [
    "$filter = \"Name='node.exe' OR Name='python.exe' OR Name='pythonw.exe' OR Name='ffmpeg.exe' OR Name='ffprobe.exe' OR Name='upscayl-bin.exe' OR Name='chrome.exe' OR Name='msedge.exe'\"",
    '$rows = Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ParentProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate,CommandLine | ForEach-Object {',
    '  [pscustomobject]@{',
    '    pid = [int]$_.ProcessId;',
    '    ppid = [int]$_.ParentProcessId;',
    '    name = [string]$_.Name;',
    '    rssBytes = [double]$_.WorkingSetSize;',
    '    cpuSec = [math]::Round(([double]$_.KernelModeTime + [double]$_.UserModeTime) / 10000000.0, 4);',
    '    startedAtMs = if ($_.CreationDate) { [int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 };',
    '    cmd = [string]$_.CommandLine',
    '  }',
    '}',
    'if ($null -eq $rows) { "[]" } else { @($rows) | ConvertTo-Json -Compress -Depth 2 }'
  ].join('\n');

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve({ ok: false, error: err?.message || 'empty output', items: [] });
        try {
          const parsed = JSON.parse(String(stdout).trim() || '[]');
          const arr = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
          const items = arr.map((r) => ({
            pid: Number(r.pid) || 0,
            ppid: Number(r.ppid) || 0,
            name: String(r.name || ''),
            rssBytes: Math.max(0, Number(r.rssBytes) || 0),
            cpuSec: Math.max(0, Number(r.cpuSec) || 0),
            startedAtMs: parseWindowsCreationDate(r.startedAtMs),
            cmd: String(r.cmd || '')
          })).filter((r) => r.pid > 0);
          resolve({ ok: true, items });
        } catch (e) {
          resolve({ ok: false, error: e?.message || 'parse failed', items: [] });
        }
      }
    );
  });
}

function parseNumericField(raw) {
  const s = String(raw ?? '').trim();
  if (!s || /n\/a|not supported|unknown/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** 解析 `nvidia-smi --query-gpu=... --format=csv,noheader,nounits` 输出。 */
export function parseNvidiaGpuCsv(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const gpus = [];
  for (const line of lines) {
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 6) continue;
    const index = parseNumericField(parts[0]);
    const name = parts[1] || 'NVIDIA GPU';
    const utilPct = parseNumericField(parts[2]);
    const memUtilPct = parseNumericField(parts[3]);
    const vramUsedMiB = parseNumericField(parts[4]);
    const vramTotalMiB = parseNumericField(parts[5]);
    const temperatureC = parts.length >= 7 ? parseNumericField(parts[6]) : null;
    const powerDrawW = parts.length >= 8 ? parseNumericField(parts[7]) : null;
    const vramUsedBytes = vramUsedMiB !== null ? Math.max(0, Math.round(vramUsedMiB * 1024 * 1024)) : 0;
    const vramTotalBytes = vramTotalMiB !== null ? Math.max(0, Math.round(vramTotalMiB * 1024 * 1024)) : 0;
    gpus.push({
      index: index !== null ? Math.round(index) : gpus.length,
      name,
      utilPct: utilPct !== null ? clampPct(utilPct) : 0,
      memUtilPct: memUtilPct !== null ? clampPct(memUtilPct) : 0,
      vramUsedBytes,
      vramTotalBytes,
      vramPct: vramTotalBytes > 0 ? clampPct((vramUsedBytes / vramTotalBytes) * 100) : 0,
      temperatureC: temperatureC !== null ? round1(temperatureC) : null,
      powerDrawW: powerDrawW !== null ? round1(powerDrawW) : null
    });
  }
  return gpus;
}

/** 解析 `nvidia-smi --query-compute-apps=pid,process_name,used_gpu_memory --format=csv,noheader,nounits` 输出。 */
export function parseNvidiaComputeAppsCsv(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const apps = [];
  for (const line of lines) {
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 2) continue;
    const pid = parseNumericField(parts[0]);
    if (pid === null || pid <= 0) continue;
    const processName = parts[1] || '';
    const vramMiB = parts.length >= 3 ? parseNumericField(parts[2]) : null;
    apps.push({
      pid: Math.round(pid),
      processName,
      vramBytes: vramMiB !== null ? Math.max(0, Math.round(vramMiB * 1024 * 1024)) : null
    });
  }
  return apps;
}

function runNvidiaSmi(args, timeoutMs = 2500) {
  return new Promise((resolve) => {
    execFile('nvidia-smi', args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) {
        return resolve({
          ok: false,
          notFound: err.code === 'ENOENT',
          error: err.message || 'nvidia-smi failed',
          stdout: ''
        });
      }
      resolve({ ok: true, notFound: false, error: '', stdout: String(stdout ?? '') });
    });
  });
}

/** 采集 NVIDIA GPU 利用率、显存占用、温度、功耗与计算进程列表（并行双调用，约 80~120ms）。 */
export async function sampleNvidiaGpu(timeoutMs = 2500) {
  const [gpuRes, appsRes] = await Promise.all([
    runNvidiaSmi([
      '--query-gpu=index,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw',
      '--format=csv,noheader,nounits'
    ], timeoutMs),
    runNvidiaSmi([
      '--query-compute-apps=pid,process_name,used_gpu_memory',
      '--format=csv,noheader,nounits'
    ], timeoutMs)
  ]);
  if (!gpuRes.ok) {
    return {
      ok: false,
      notFound: gpuRes.notFound,
      error: gpuRes.error,
      gpus: [],
      apps: []
    };
  }
  const gpus = parseNvidiaGpuCsv(gpuRes.stdout);
  const apps = appsRes.ok ? parseNvidiaComputeAppsCsv(appsRes.stdout) : [];
  return { ok: gpus.length > 0, notFound: false, error: '', gpus, apps };
}

function readHostCpuTicks(osMod) {
  const cpus = typeof osMod?.cpus === 'function' ? osMod.cpus() : [];
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c?.times || {};
    const cIdle = Number(t.idle) || 0;
    const cTotal = cIdle + (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.irq) || 0);
    idle += cIdle;
    total += cTotal;
  }
  return { cores: cpus.length || 1, model: String(cpus[0]?.model || '').trim(), idle, total };
}

export function createSystemResourceMonitor({
  root = '',
  cfg = {},
  now = () => Date.now(),
  osMod = os,
  proc = process,
  sampleProcesses = null,
  sampleGpu = null,
  processCacheTtlMs = 3500,
  historyLimit = 60
} = {}) {
  const selfPid = Number(proc?.pid) || 0;
  const snowlumaDir = String(cfg?.snowluma?.homeDir || '').trim();
  const sampler = typeof sampleProcesses === 'function'
    ? sampleProcesses
    : (proc?.platform === 'win32'
      ? () => sampleWindowsProcesses(3500)
      : async () => ({ ok: false, error: 'unsupported platform', items: [] }));
  const gpuSampler = typeof sampleGpu === 'function'
    ? sampleGpu
    : () => sampleNvidiaGpu(2500);

  let elMonitor = null;
  try {
    elMonitor = monitorEventLoopDelay({ resolution: 20 });
    elMonitor.enable();
  } catch {
    elMonitor = null;
  }

  let prevHostTicks = readHostCpuTicks(osMod);
  let prevBridgeCpu = typeof proc?.cpuUsage === 'function' ? proc.cpuUsage() : { user: 0, system: 0 };
  let prevBridgeAt = now();
  let lastHostCpuPct = 0;
  let lastBridgeCpuPct = 0;

  let prevProcCpuMap = new Map(); // pid -> { cpuSec, at }
  let lastProcAt = 0;
  let lastProcResult = null;
  let inFlight = null;

  let gpuMissing = false;
  let lastGpuAt = 0;
  let lastGpuResult = null;
  let gpuInFlight = null;

  const history = [];

  function readBridgeMetrics(tsNow, cores) {
    const mem = typeof proc?.memoryUsage === 'function' ? proc.memoryUsage() : {};
    const curCpu = typeof proc?.cpuUsage === 'function' ? proc.cpuUsage() : { user: 0, system: 0 };
    const dtMs = tsNow - prevBridgeAt;
    if (dtMs >= 250) {
      const du = (Number(curCpu.user) || 0) - (Number(prevBridgeCpu.user) || 0);
      const ds = (Number(curCpu.system) || 0) - (Number(prevBridgeCpu.system) || 0);
      const cpuMs = Math.max(0, (du + ds) / 1000);
      // 归一化到宿主机总核数（0~100%），与任务管理器口径一致
      lastBridgeCpuPct = clampPct((cpuMs / (dtMs * Math.max(1, cores))) * 100);
      prevBridgeCpu = curCpu;
      prevBridgeAt = tsNow;
    }

    let lagMeanMs = 0;
    let lagP95Ms = 0;
    if (elMonitor) {
      try {
        const meanNs = Number(elMonitor.mean);
        const p95Ns = Number(elMonitor.percentile(95));
        if (Number.isFinite(meanNs) && meanNs > 0) lagMeanMs = round2(meanNs / 1e6);
        if (Number.isFinite(p95Ns) && p95Ns > 0) lagP95Ms = round2(p95Ns / 1e6);
        elMonitor.reset();
      } catch {}
    }

    const heapUsedBytes = Math.max(0, Number(mem.heapUsed) || 0);
    const heapTotalBytes = Math.max(0, Number(mem.heapTotal) || 0);
    return {
      pid: selfPid,
      uptimeSec: Math.round(typeof proc?.uptime === 'function' ? proc.uptime() : 0),
      rssBytes: Math.max(0, Number(mem.rss) || 0),
      heapUsedBytes,
      heapTotalBytes,
      heapPct: heapTotalBytes > 0 ? clampPct((heapUsedBytes / heapTotalBytes) * 100) : 0,
      externalBytes: Math.max(0, Number(mem.external) || 0),
      cpuPct: lastBridgeCpuPct,
      eventLoopLagMeanMs: lagMeanMs,
      eventLoopLagP95Ms: lagP95Ms
    };
  }

  function readHostMetrics() {
    const curTicks = readHostCpuTicks(osMod);
    const dTotal = curTicks.total - prevHostTicks.total;
    const dIdle = curTicks.idle - prevHostTicks.idle;
    if (dTotal > 0) {
      lastHostCpuPct = clampPct(((dTotal - dIdle) / dTotal) * 100);
      prevHostTicks = curTicks;
    }
    const totalMemBytes = Math.max(1, Number(osMod?.totalmem?.()) || 1);
    const freeMemBytes = Math.max(0, Number(osMod?.freemem?.()) || 0);
    const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes);
    return {
      cpuCores: curTicks.cores,
      cpuModel: curTicks.model,
      cpuPct: lastHostCpuPct,
      totalMemBytes,
      freeMemBytes,
      usedMemBytes,
      memPct: clampPct((usedMemBytes / totalMemBytes) * 100),
      uptimeSec: Math.round(Number(osMod?.uptime?.()) || 0)
    };
  }

  async function refreshProcesses(tsNow, cores, ttlMs = processCacheTtlMs) {
    if (lastProcResult && (tsNow - lastProcAt) < ttlMs) {
      return lastProcResult;
    }
    if (!inFlight) {
      inFlight = (async () => {
        const res = await sampler();
        const sampledAt = now();
        const rawItems = Array.isArray(res?.items) ? res.items : [];
        const selected = selectProjectProcesses(rawItems, { selfPid, root, snowlumaDir });
        const nextCpuMap = new Map();

        const rows = selected.map(({ proc: p, role, service }) => {
          const prev = prevProcCpuMap.get(p.pid);
          let cpuPct = 0;
          if (prev && sampledAt > prev.at && Number.isFinite(p.cpuSec)) {
            const dtSec = (sampledAt - prev.at) / 1000;
            const dCpu = Math.max(0, p.cpuSec - prev.cpuSec);
            cpuPct = clampPct((dCpu / (dtSec * Math.max(1, cores))) * 100);
          }
          nextCpuMap.set(p.pid, { cpuSec: p.cpuSec, at: sampledAt });
          const uptimeSec = p.startedAtMs > 0 ? Math.max(0, Math.round((sampledAt - p.startedAtMs) / 1000)) : 0;
          return {
            pid: p.pid,
            ppid: p.ppid,
            name: p.name,
            role,
            roleLabel: ROLE_META[role]?.label || role,
            color: ROLE_META[role]?.color || '#64748b',
            service,
            rssBytes: Math.max(0, Number(p.rssBytes) || 0),
            cpuPct,
            uptimeSec
          };
        });

        prevProcCpuMap = nextCpuMap;
        lastProcAt = sampledAt;
        lastProcResult = {
          ok: res?.ok === true,
          sampledAt,
          error: res?.ok ? '' : String(res?.error || ''),
          rows
        };
        return lastProcResult;
      })().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  }

  async function refreshGpu(tsNow, ttlMs = processCacheTtlMs) {
    if (gpuMissing) {
      return { ok: false, notFound: true, error: 'nvidia-smi not found', gpus: [], apps: [] };
    }
    if (lastGpuResult && (tsNow - lastGpuAt) < ttlMs) {
      return lastGpuResult;
    }
    if (!gpuInFlight) {
      gpuInFlight = (async () => {
        const res = await gpuSampler();
        if (res?.notFound) gpuMissing = true;
        lastGpuAt = now();
        lastGpuResult = {
          ok: res?.ok === true && Array.isArray(res?.gpus) && res.gpus.length > 0,
          notFound: res?.notFound === true,
          error: res?.ok ? '' : String(res?.error || ''),
          gpus: Array.isArray(res?.gpus) ? res.gpus : [],
          apps: Array.isArray(res?.apps) ? res.apps : []
        };
        return lastGpuResult;
      })().finally(() => {
        gpuInFlight = null;
      });
    }
    return gpuInFlight;
  }

  function summarizeGpu(gpuSnap, projectRows) {
    const gpus = Array.isArray(gpuSnap?.gpus) ? gpuSnap.gpus : [];
    if (!gpuSnap?.ok || gpus.length === 0) {
      return {
        available: false,
        error: gpuSnap?.error || '',
        count: 0,
        name: '',
        utilPct: 0,
        memUtilPct: 0,
        vramUsedBytes: 0,
        vramTotalBytes: 0,
        vramPct: 0,
        temperatureC: null,
        powerDrawW: null,
        projectGpuProcessCount: 0,
        projectVramBytes: null,
        gpus: []
      };
    }

    const apps = Array.isArray(gpuSnap.apps) ? gpuSnap.apps : [];
    const gpuAppByPid = new Map();
    for (const a of apps) {
      const pid = Number(a?.pid);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      const prev = gpuAppByPid.get(pid);
      const nextBytes = a.vramBytes != null && Number.isFinite(Number(a.vramBytes)) ? Number(a.vramBytes) : null;
      if (!prev) {
        gpuAppByPid.set(pid, { vramBytes: nextBytes });
      } else if (nextBytes !== null) {
        prev.vramBytes = (prev.vramBytes ?? 0) + nextBytes;
      }
    }

    let projectGpuProcessCount = 0;
    let projectVramSum = 0;
    let hasProjectVramNumber = false;
    for (const row of projectRows) {
      const hit = gpuAppByPid.get(row.pid);
      if (hit) {
        row.gpuActive = true;
        row.vramBytes = hit.vramBytes;
        projectGpuProcessCount++;
        if (hit.vramBytes !== null) {
          projectVramSum += hit.vramBytes;
          hasProjectVramNumber = true;
        }
      } else {
        row.gpuActive = false;
        row.vramBytes = null;
      }
    }

    const vramUsedBytes = gpus.reduce((s, g) => s + (Number(g.vramUsedBytes) || 0), 0);
    const vramTotalBytes = gpus.reduce((s, g) => s + (Number(g.vramTotalBytes) || 0), 0);
    const avgUtil = gpus.reduce((s, g) => s + (Number(g.utilPct) || 0), 0) / gpus.length;
    const avgMemUtil = gpus.reduce((s, g) => s + (Number(g.memUtilPct) || 0), 0) / gpus.length;
    const temps = gpus.map((g) => g.temperatureC).filter((v) => v !== null && Number.isFinite(v));
    const powers = gpus.map((g) => g.powerDrawW).filter((v) => v !== null && Number.isFinite(v));

    return {
      available: true,
      error: '',
      count: gpus.length,
      name: gpus.length === 1 ? gpus[0].name : `${gpus[0].name} 等 ${gpus.length} 卡`,
      utilPct: clampPct(avgUtil),
      memUtilPct: clampPct(avgMemUtil),
      vramUsedBytes,
      vramTotalBytes,
      vramPct: vramTotalBytes > 0 ? clampPct((vramUsedBytes / vramTotalBytes) * 100) : 0,
      temperatureC: temps.length ? round1(Math.max(...temps)) : null,
      powerDrawW: powers.length ? round1(powers.reduce((a, b) => a + b, 0)) : null,
      projectGpuProcessCount,
      projectVramBytes: hasProjectVramNumber ? projectVramSum : null,
      gpus: gpus.map((g) => ({ ...g }))
    };
  }

  async function snapshot({ intervalMs = null } = {}) {
    const tsNow = now();
    const parsedInterval = Number(intervalMs);
    const hasCustomInterval = Number.isFinite(parsedInterval) && parsedInterval > 0;
    const effectiveTtlMs = hasCustomInterval
      ? Math.min(10000, Math.max(900, Math.round(parsedInterval * 0.85)))
      : processCacheTtlMs;
    const historyMinGapMs = hasCustomInterval
      ? Math.min(900, Math.max(400, Math.round(parsedInterval * 0.6)))
      : 900;

    const host = readHostMetrics();
    const bridge = readBridgeMetrics(tsNow, host.cpuCores);
    const [procSnap, gpuSnap] = await Promise.all([
      refreshProcesses(tsNow, host.cpuCores, effectiveTtlMs),
      refreshGpu(tsNow, effectiveTtlMs)
    ]);

    const rows = Array.isArray(procSnap?.rows) ? procSnap.rows.map((r) => ({ ...r })) : [];
    const selfRow = rows.find((r) => r.pid === selfPid);
    if (selfRow) {
      // 自身进程优先使用 Node 内置即时 RSS / CPU 口径
      selfRow.rssBytes = Math.max(selfRow.rssBytes, bridge.rssBytes);
      selfRow.cpuPct = bridge.cpuPct;
      selfRow.uptimeSec = bridge.uptimeSec;
    } else if (selfPid > 0) {
      rows.push({
        pid: selfPid,
        ppid: 0,
        name: 'node.exe',
        role: 'bridge',
        roleLabel: ROLE_META.bridge.label,
        color: ROLE_META.bridge.color,
        service: 'qq-bridge 主进程',
        rssBytes: bridge.rssBytes,
        cpuPct: bridge.cpuPct,
        uptimeSec: bridge.uptimeSec
      });
    }

    rows.sort((a, b) => (b.rssBytes - a.rssBytes) || (b.cpuPct - a.cpuPct) || (a.pid - b.pid));

    const gpu = summarizeGpu(gpuSnap, rows);

    const totalMemoryBytes = rows.reduce((s, r) => s + r.rssBytes, 0);
    const totalCpuPct = clampPct(rows.reduce((s, r) => s + r.cpuPct, 0));
    const memorySharePct = clampPct((totalMemoryBytes / host.totalMemBytes) * 100);

    const roleBuckets = new Map();
    for (const r of rows) {
      const b = roleBuckets.get(r.role) || {
        role: r.role,
        label: r.roleLabel,
        color: r.color,
        order: ROLE_META[r.role]?.order ?? 99,
        count: 0,
        rssBytes: 0,
        cpuPct: 0
      };
      b.count++;
      b.rssBytes += r.rssBytes;
      b.cpuPct = clampPct(b.cpuPct + r.cpuPct);
      roleBuckets.set(r.role, b);
    }
    const byRole = [...roleBuckets.values()]
      .map((b) => ({
        role: b.role,
        label: b.label,
        color: b.color,
        count: b.count,
        rssBytes: b.rssBytes,
        sharePct: totalMemoryBytes > 0 ? clampPct((b.rssBytes / totalMemoryBytes) * 100) : 0,
        cpuPct: b.cpuPct
      }))
      .sort((a, b) => (b.rssBytes - a.rssBytes));

    const lastPt = history[history.length - 1];
    if (!lastPt || (tsNow - lastPt.at) >= historyMinGapMs) {
      history.push({
        at: tsNow,
        projectMemBytes: totalMemoryBytes,
        projectCpuPct: totalCpuPct,
        hostMemPct: host.memPct,
        hostCpuPct: host.cpuPct,
        gpuUtilPct: gpu.available ? gpu.utilPct : 0,
        vramPct: gpu.available ? gpu.vramPct : 0,
        vramUsedBytes: gpu.available ? gpu.vramUsedBytes : 0,
        bridgeRssBytes: bridge.rssBytes,
        bridgeHeapBytes: bridge.heapUsedBytes,
        eventLoopLagP95Ms: bridge.eventLoopLagP95Ms
      });
      if (history.length > historyLimit) history.shift();
    }

    return {
      ok: true,
      at: tsNow,
      host,
      gpu,
      bridge,
      project: {
        processTreeAvailable: procSnap?.ok === true,
        processTreeError: procSnap?.error || '',
        processCount: rows.length,
        totalMemoryBytes,
        memorySharePct,
        totalCpuPct,
        byRole,
        processes: rows
      },
      history: history.map((pt) => ({ ...pt }))
    };
  }

  function dispose() {
    try { elMonitor?.disable?.(); } catch {}
  }

  return { snapshot, dispose };
}
