// restart-bridge.mjs — 切模型后重启桥接的唯一实现。
//
// 踩过的坑：
//   ① 必须先杀守护窗口（cmd.exe 跑 start.bat），再杀桥接本体；只杀后者会被守护在
//      5 秒后自动拉起，看起来像"旧进程没死"。
//   ② 桥接本体的命令行可能是相对/绝对路径，不能只匹配一种写法。
//   ③ state/bridge.lock 不一定会被旧进程清掉，拉新实例前要删。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const NODE_EXE = 'C:\\Program Files\\nodejs\\node.exe';

const ps = (cmd) => spawnSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' });

export async function restartBridge({ bridgeDir, port = 3100, log = console.log, waitMs = 30000 } = {}) {
  const dir = path.resolve(bridgeDir);
  const dirName = path.basename(dir);
  log('');
  log('  正在重启桥接 …');

  // ① 守护窗口（cmd.exe 跑 start.bat）；② 桥接本体
  ps(`Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like '*${dirName}*start.bat*' -and $_.CommandLine -notlike '*stop*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
  ps(`Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*bridge.js*' -and $_.CommandLine -notlike '*mcp-*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
  await new Promise((r) => setTimeout(r, 2500));
  try {
    fs.rmSync(path.join(dir, 'state', 'bridge.lock'), { force: true });
  } catch {}

  spawnSync('powershell', [
    '-NoProfile',
    '-Command',
    `Start-Process -FilePath '${NODE_EXE}' -ArgumentList '"${path.join(dir, 'src', 'bridge.js')}"' -WorkingDirectory '${dir}' -WindowStyle Hidden`
  ], { encoding: 'utf8' });

  // 等启动并确认（401 = 控制台鉴权在，进程已就绪）
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
      if (r.status === 401 || r.status === 200) return { ok: true };
    } catch {}
  }
  return { ok: false };
}
