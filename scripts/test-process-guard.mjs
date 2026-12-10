// R5-3 行为回归：单实例进程锁与自重启端口等待（src/bridge/process-guard.js）
//
// 覆盖两类断言：
//   1. 必须放行：首次创建锁、空锁/非法 PID/ESRCH 僵尸锁自动接管、未监听端口立即返回空闲
//   2. 必须拦截：存活 PID 拒绝覆盖并以 code=2 退出、非本进程 PID 不误删锁、占用端口超时返回 false
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createProcessGuard, waitForPortFree } from '../src/bridge/process-guard.js';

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-process-guard-'));
try {
  // 1. 首次创建锁 + releaseLock 校验 PID
  {
    const lockFile = path.join(tmp, 'first.lock');
    const guardA = createProcessGuard({ lockFile, pid: 10001, errLog: () => {} });
    check('首次 acquireLock 成功', guardA.acquireLock() === true);
    check('锁文件写入当前 PID', fs.readFileSync(lockFile, 'utf8').trim() === '10001');

    const guardOther = createProcessGuard({ lockFile, pid: 10002, errLog: () => {} });
    check('必须拦截：非持有者 releaseLock 不得删锁', guardOther.releaseLock() === false && fs.existsSync(lockFile));
    check('必须放行：持有者 releaseLock 删除锁文件', guardA.releaseLock() === true && !fs.existsSync(lockFile));
  }

  // 2. 存活 PID 冲突必须拦截（exit 2）
  {
    const lockFile = path.join(tmp, 'alive.lock');
    fs.writeFileSync(lockFile, '20002', 'utf8');
    let exitCode = null;
    const guard = createProcessGuard({
      lockFile,
      pid: 20003,
      kill: () => true, // kill(pid, 0) 不抛错表示存活
      exit: (code) => { exitCode = code; },
      errLog: () => {}
    });
    const ok = guard.acquireLock();
    check('必须拦截：存活 PID 抢锁失败', ok === false && exitCode === 2, `ok=${ok} exit=${exitCode}`);
    check('必须拦截：存活 PID 锁文件保持原值', fs.readFileSync(lockFile, 'utf8').trim() === '20002');
  }

  // 3. 过期锁（ESRCH / 空内容 / 非法数字）必须自动接管
  {
    const lockFile = path.join(tmp, 'stale.lock');
    fs.writeFileSync(lockFile, '30001', 'utf8');
    const guard = createProcessGuard({
      lockFile,
      pid: 30002,
      kill: () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e; },
      exit: () => { throw new Error('should not exit'); },
      errLog: () => {}
    });
    check('必须放行：ESRCH 过期锁自动接管', guard.acquireLock() === true);
    check('接管后更新为新 PID', fs.readFileSync(lockFile, 'utf8').trim() === '30002');

    fs.writeFileSync(lockFile, '   ', 'utf8');
    check('必须放行：空锁文件自动接管', guard.acquireLock() === true);
    fs.writeFileSync(lockFile, 'not-a-pid', 'utf8');
    check('必须放行：非法 PID 文本自动接管', guard.acquireLock() === true);
    guard.releaseLock();
  }

  // 4. 自重启锁释放等待 + 端口释放等待
  {
    const lockFile = path.join(tmp, 'restart.lock');
    fs.writeFileSync(lockFile, '40001', 'utf8');
    let ticks = 0;
    const guard = createProcessGuard({
      lockFile,
      pid: 40002,
      sleep: async () => {
        ticks += 1;
        if (ticks >= 2 && fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
      },
      errLog: () => {}
    });
    const released = await guard.waitRestartLockRelease(2000);
    check('自重启等待父进程删锁后返回 true', released === true && ticks >= 2);
  }

  // 5. waitForPortFree：占用端口拦截 vs 释放后放行
  {
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const busy = await waitForPortFree(port, 120, () => new Promise((r) => setTimeout(r, 30)));
    check('必须拦截：监听中的端口超时返回 false', busy === false);
    await new Promise((r) => srv.close(r));
    const free = await waitForPortFree(port, 1500, () => new Promise((r) => setTimeout(r, 20)));
    check('必须放行：关闭监听后端口探测返回 true', free === true);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
