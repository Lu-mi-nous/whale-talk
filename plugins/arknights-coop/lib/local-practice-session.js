import { once } from 'node:events';
import { createInterface } from 'node:readline';

export async function runLocalPracticeSession({ input, signal, execute, announce, reportError }) {
  signal?.throwIfAborted();
  const terminal = createInterface({ input, terminal: false, crlfDelay: Infinity });
  const closed = once(terminal, 'close');
  const close = () => terminal.close();
  let trial;
  let pending;

  terminal.on('line', line => {
    const words = line.trim().split(/\s+/);
    const [command] = words;
    if (!command) return;
    if (command === 'quit' && words.length === 1) return close();
    if (command === 'stop' && words.length === 1) {
      trial?.abort();
      return;
    }
    if (trial) {
      reportError('已有试跑正在进行。可输入 stop 停止本次试跑。');
      return;
    }
    trial = new AbortController();
    const trialSignal = signal ? AbortSignal.any([signal, trial.signal]) : trial.signal;
    pending = Promise.resolve().then(() => execute(words, trialSignal))
      .catch(error => reportError(trialSignal.aborted ? '试跑已停止' : error.message))
      .finally(() => {
        trial = null;
        if (!signal?.aborted) announce('会话空闲，可继续输入测试命令。');
      });
  });
  signal?.addEventListener('abort', close, { once: true });
  announce('执行器已就绪。输入 inspect、timed-round、play-express 或 agent。输入 stop 停止本次试跑，输入 quit 关闭会话。');
  try {
    await closed;
  } finally {
    signal?.removeEventListener('abort', close);
    trial?.abort();
    await pending;
  }
}
