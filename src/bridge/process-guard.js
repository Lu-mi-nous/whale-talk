// 单实例进程锁与自重启端口就绪等待（R5-3）。
//
// 防止多个桥接进程同时运行抢消息、互相覆盖映射；
// 支持控制台自重启时等待父进程释放锁文件与 HTTP 监听端口。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitForPortFree(port, timeoutMs, sleep = defaultSleep) {
  const probe = () => new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (busy) => { try { sock.destroy(); } catch {} resolve(!busy); };
    sock.setTimeout(400);
    sock.on('connect', () => done(true));
    sock.on('timeout', () => done(false));
    sock.on('error', () => done(false));
  });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await sleep(150);
  }
  return false;
}

export function createProcessGuard({
  lockFile,
  pid = process.pid,
  kill = (targetPid, sig) => process.kill(targetPid, sig),
  exit = (code) => process.exit(code),
  sleep = defaultSleep,
  errLog = (...args) => console.error(...args)
} = {}) {
  const LOCK_FILE = path.resolve(String(lockFile));

  function acquireLock() {
    fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
    const tryCreate = () => {
      try {
        fs.writeFileSync(LOCK_FILE, String(pid), { flag: 'wx', mode: 0o600 });
        return true;
      } catch (error) {
        if (error?.code === 'EEXIST') return false;
        throw error;
      }
    };
    if (tryCreate()) return true;

    let stale = false;
    try {
      const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
      if (!content) {
        stale = true;
      } else {
        const holderPid = Number(content);
        if (!Number.isInteger(holderPid) || holderPid <= 0) {
          stale = true;
        } else {
          try {
            kill(holderPid, 0);
          } catch (error) {
            if (error?.code === 'ESRCH') stale = true;
            else {
              errLog(`[bridge] 已有实例在运行（PID ${holderPid}，锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
              exit(2);
              return false;
            }
          }
        }
      }
    } catch (readError) {
      errLog(`[bridge] 无法读取锁文件 ${LOCK_FILE}：${readError?.message ?? readError}`);
      exit(1);
      return false;
    }

    if (stale) {
      errLog('[bridge] 检测到过期锁文件（PID 不存在或为空），删除后重试…');
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      if (tryCreate()) return true;
    }
    errLog(`[bridge] 已有实例在运行（锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
    exit(2);
    return false;
  }

  function releaseLock() {
    try {
      if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === pid) {
        fs.unlinkSync(LOCK_FILE);
        return true;
      }
    } catch {}
    return false;
  }

  async function waitRestartLockRelease(timeoutMs = 5000) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
      if (!fs.existsSync(LOCK_FILE)) return true;
      await sleep(150);
    }
    return !fs.existsSync(LOCK_FILE);
  }

  return {
    lockFile: LOCK_FILE,
    acquireLock,
    releaseLock,
    waitRestartLockRelease,
    waitForPortFree: (port, timeoutMs) => waitForPortFree(port, timeoutMs, sleep)
  };
}
