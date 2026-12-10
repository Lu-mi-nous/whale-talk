// 控制台运维：安全重启本机 DSH（DeepSeek Harness）及其 MCP 子进程。
//
// 复用 start-all.ps1 / stop-all.ps1 / restart-dsh.ps1 的经验：
//   1. 只允许重启本机（127.0.0.1 / localhost / ::1）DSH，绝不误杀桥接自身；
//   2. 先清 DSH 的 MCP stdio 子进程再停 DSH，等待端口与日志文件句柄释放；
//   3. 以覆写模式（'w'）打开 state/dsh-web.{out,err}.log，避免 readDshLaunchToken 读到旧令牌；
//   4. 端口与新令牌就绪后执行 ensure-dsh-provider.mjs 自愈，再触发桥接重连确认。
import defaultFs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import defaultPath from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { readDshLaunchToken } from './dsh-client.js';
import { waitForPortFree } from './bridge/process-guard.js';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 校验并解析本机 DSH 地址；非本机地址拒绝重启。 */
export function parseLocalDshTarget(baseUrl = 'http://127.0.0.1:3080') {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || 'http://127.0.0.1:3080'));
  } catch {
    return { ok: false, error: `DSH 地址不合法：${baseUrl}` };
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    return { ok: false, error: `DSH 地址（${parsed.hostname}）不是本机服务，无法从控制台重启` };
  }
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  return { ok: true, host: parsed.hostname, port, baseUrl: parsed.origin };
}

/** 定位本机 DSH 启动命令。优先直接用 node 跑 bin.js，避免额外的 cmd.exe 壳。 */
export function resolveDshLauncher({
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  existsSync = defaultFs.existsSync,
  path = defaultPath
} = {}) {
  if (platform === 'win32') {
    const npmDir = env.APPDATA ? path.join(env.APPDATA, 'npm') : '';
    if (npmDir) {
      const binJs = path.join(npmDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (existsSync(binJs)) {
        return { command: execPath, args: [binJs, 'web', '--no-open'], display: binJs };
      }
      const dshCmd = path.join(npmDir, 'dsh.cmd');
      if (existsSync(dshCmd)) {
        return { command: 'cmd.exe', args: ['/c', dshCmd, 'web', '--no-open'], display: dshCmd };
      }
    }
    return null;
  }
  return { command: 'dsh', args: ['web', '--no-open'], display: 'dsh' };
}

function escapePsSingle(text) {
  return String(text ?? '').replace(/'/g, "''");
}

/** Windows：先停本桥接名下的 MCP 子进程，再停监听端口或命令行匹配的 DSH 进程。 */
function defaultStopDshProcesses({ port, root, selfPid = process.pid, platform = process.platform }) {
  if (platform !== 'win32') {
    return Promise.resolve({ stoppedDsh: [], stoppedMcp: [] });
  }
  const rootLit = escapePsSingle(root || '');
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$port = ${Number(port)}`,
    `$selfPid = ${Number(selfPid)}`,
    `$rootRe = [regex]::Escape('${rootLit}')`,
    "$procs = @(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\")",
    '$dshPids = New-Object System.Collections.Generic.HashSet[int]',
    'foreach ($c in @(Get-NetTCPConnection -LocalPort $port -State Listen)) { if ($c.OwningProcess -gt 4 -and $c.OwningProcess -ne $selfPid) { [void]$dshPids.Add([int]$c.OwningProcess) } }',
    "foreach ($p in $procs) { $cmd = [string]$p.CommandLine; if ($cmd -match '@deepseek-ai[\\\\/]dsh|dsh[\\\\/]lib[\\\\/]bin\\.js' -and [int]$p.ProcessId -ne $selfPid) { [void]$dshPids.Add([int]$p.ProcessId) } }",
    '$mcpPids = New-Object System.Collections.Generic.HashSet[int]',
    'foreach ($p in $procs) {',
    '  $id = [int]$p.ProcessId',
    '  if ($id -le 4 -or $id -eq $selfPid) { continue }',
    '  $cmd = [string]$p.CommandLine',
    "  if ($cmd -match 'mcp-(?:snowluma-safe|host-server|web-search-safe)\\.js') {",
    '    if ($dshPids.Contains([int]$p.ParentProcessId) -or ($rootRe -and $cmd -match $rootRe)) { [void]$mcpPids.Add($id) }',
    '  }',
    '}',
    '$stoppedMcp = @(); foreach ($id in $mcpPids) { Stop-Process -Id $id -Force; $stoppedMcp += $id }',
    '$stoppedDsh = @(); foreach ($id in $dshPids) { Stop-Process -Id $id -Force; $stoppedDsh += $id }',
    '$all = @($stoppedMcp) + @($stoppedDsh)',
    'if ($all.Count -gt 0) { Wait-Process -Id $all -Timeout 5 }',
    '@{ stoppedDsh = $stoppedDsh; stoppedMcp = $stoppedMcp } | ConvertTo-Json -Compress'
  ].join('\n');

  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 20000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`停止旧 DSH 进程失败：${String(stderr || error.message).trim()}`));
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout || '').trim() || '{}');
          const toArr = (v) => Array.isArray(v) ? v : (v != null ? [v] : []);
          resolve({ stoppedDsh: toArr(parsed.stoppedDsh), stoppedMcp: toArr(parsed.stoppedMcp) });
        } catch {
          resolve({ stoppedDsh: [], stoppedMcp: [] });
        }
      }
    );
  });
}

async function defaultWaitForPortOpen(port, timeoutMs, sleep = defaultSleep) {
  const probe = () => new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { try { sock.destroy(); } catch {} resolve(ok); };
    sock.setTimeout(500);
    sock.on('connect', () => done(true));
    sock.on('timeout', () => done(false));
    sock.on('error', () => done(false));
  });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await sleep(300);
  }
  return probe();
}

async function openLogWithRetry(fs, file, sleep) {
  let lastError;
  for (let i = 0; i < 8; i += 1) {
    try {
      return fs.openSync(file, 'w');
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EBUSY' && error?.code !== 'EPERM') throw error;
      await sleep(250);
    }
  }
  throw lastError;
}

async function defaultSpawnDsh({ launcher, outLog, errLog, cwd, fs, sleep }) {
  fs.mkdirSync(defaultPath.dirname(outLog), { recursive: true });
  const outFd = await openLogWithRetry(fs, outLog, sleep);
  let errFd = null;
  try {
    errFd = await openLogWithRetry(fs, errLog, sleep);
    const child = spawn(launcher.command, launcher.args, {
      cwd: cwd || os.homedir(),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd]
    });
    child.unref();
    return child.pid;
  } finally {
    try { fs.closeSync(outFd); } catch {}
    if (errFd != null) { try { fs.closeSync(errFd); } catch {} }
  }
}

function defaultRunEnsureProvider({ root, execPath, fs, path }) {
  const script = path.join(root, 'scripts', 'ensure-dsh-provider.mjs');
  if (!fs.existsSync(script)) return Promise.resolve('');
  return new Promise((resolve) => {
    execFile(execPath, [script], { cwd: root, windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => {
      resolve(`${stdout ?? ''}${stderr ?? ''}${err ? `\n[exit ${err.code}]` : ''}`.trim());
    });
  });
}

export function createDshRestarter({
  root = process.cwd(),
  stateDir = defaultPath.join(root, 'state'),
  cfg = {},
  api = null,
  live = null,
  ops = {},
  fs = defaultFs,
  path = defaultPath,
  log = () => {},
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  stopProcesses = defaultStopDshProcesses,
  spawnDsh = defaultSpawnDsh,
  waitPortFree = waitForPortFree,
  waitPortOpen = defaultWaitForPortOpen,
  readToken = readDshLaunchToken,
  runEnsureProvider = defaultRunEnsureProvider,
  sleep = defaultSleep,
  portFreeTimeoutMs = 10000,
  portOpenTimeoutMs = 60000,
  tokenTimeoutMs = 20000,
  reconnectTimeoutMs = 30000
} = {}) {
  const logLine = (message) => { try { log?.(message); } catch {} };
  let inFlight = null;
  let phase = '';
  let lastError = '';
  let startedAt = 0;
  let finishedAt = 0;

  function status() {
    const dshReady = Boolean(live?.dshReady);
    const restarting = Boolean(inFlight);
    return {
      ok: true,
      restarting,
      dshReady,
      ready: !restarting && dshReady,
      phase,
      error: lastError,
      startedAt,
      finishedAt
    };
  }

  function restart() {
    if (inFlight) {
      return { ok: false, status: 409, error: 'DSH 正在重启中，请稍候' };
    }
    const target = parseLocalDshTarget(cfg?.dsh?.baseUrl);
    if (!target.ok) {
      return { ok: false, status: 400, error: target.error };
    }
    const launcher = resolveDshLauncher({ platform, env, execPath, existsSync: fs.existsSync, path });
    if (!launcher) {
      return { ok: false, status: 500, error: '找不到本机 DSH 启动器（请确认已安装 @deepseek-ai/dsh）' };
    }

    phase = '停止旧 DSH 进程';
    lastError = '';
    startedAt = Date.now();
    finishedAt = 0;
    if (live) live.dshReady = false;
    try { api?._resetAuth?.(); } catch {}

    const outLog = path.join(stateDir, 'dsh-web.out.log');
    const errLog = path.join(stateDir, 'dsh-web.err.log');

    inFlight = (async () => {
      try {
        logLine(`控制台：开始重启 DSH（:${target.port}）及其 MCP 子进程…`);
        const stopped = await stopProcesses({ port: target.port, root, selfPid: process.pid, platform });
        if (stopped?.stoppedDsh?.length || stopped?.stoppedMcp?.length) {
          logLine(`控制台：已停止 DSH(${(stopped.stoppedDsh || []).join(',') || '无'}) / MCP(${(stopped.stoppedMcp || []).join(',') || '无'})`);
        }

        const freed = await waitPortFree(target.port, portFreeTimeoutMs, sleep);
        if (!freed) {
          throw new Error(`旧 DSH 进程未能在 ${Math.round(portFreeTimeoutMs / 1000)} 秒内释放 :${target.port} 端口`);
        }
        await sleep(300);

        phase = '启动新 DSH 进程';
        const pid = await spawnDsh({ launcher, outLog, errLog, cwd: os.homedir(), fs, sleep });
        logLine(`控制台：已拉起新 DSH 进程（PID ${pid ?? '未知'}）`);

        phase = '等待端口与启动令牌';
        const opened = await waitPortOpen(target.port, portOpenTimeoutMs, sleep);
        if (!opened) {
          throw new Error(`DSH 启动超时（:${target.port} 未监听），请查看 state/dsh-web.err.log`);
        }

        if (!api?.staticToken) {
          const tokenDeadline = Date.now() + tokenTimeoutMs;
          let token = '';
          while (Date.now() < tokenDeadline) {
            token = readToken(outLog);
            if (token) break;
            await sleep(250);
          }
          if (!token) {
            logLine('控制台：未在 state/dsh-web.out.log 读到新启动令牌，继续尝试探活重连…');
          }
        }

        phase = '校验 provider 配置';
        const ensureOut = await runEnsureProvider({ root, execPath, fs, path });
        if (ensureOut) {
          for (const line of String(ensureOut).split(/\r?\n/)) {
            if (line.trim()) logLine(`[DSH 重启] ${line.trim()}`);
          }
        }

        phase = '等待桥接重连';
        try { api?._resetAuth?.(); } catch {}
        const reconnectDeadline = Date.now() + reconnectTimeoutMs;
        let connected = false;
        while (Date.now() < reconnectDeadline) {
          try {
            if (typeof ops?.checkDsh === 'function') {
              await ops.checkDsh();
              if (live?.dshReady) { connected = true; break; }
            } else if (typeof api?.host?.describe === 'function') {
              await api.host.describe({});
              if (live) live.dshReady = true;
              connected = true;
              break;
            } else {
              if (live) live.dshReady = true;
              connected = true;
              break;
            }
          } catch { /* 等待 DSH 完全就绪 */ }
          await sleep(1000);
        }
        if (!connected) {
          throw new Error('DSH 端口已监听，但桥接重连超时，请查看 state/bridge.log 与 state/dsh-web.err.log');
        }
        phase = '';
        logLine('控制台：DSH 已重启并恢复就绪');
      } catch (error) {
        lastError = String(error?.message ?? error);
        phase = '';
        logLine(`控制台：重启 DSH 失败：${lastError}`);
      } finally {
        inFlight = null;
        finishedAt = Date.now();
      }
    })();

    return { ok: true, restarting: true, message: '正在重启 DSH（约 10~30 秒恢复）…' };
  }

  return { restart, status, waitForDone: () => inFlight };
}
