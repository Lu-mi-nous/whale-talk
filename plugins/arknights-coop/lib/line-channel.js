// Single-request line protocol for trusted local workers. Limit one response and its size.
export function lineChannel(readable, writable = readable) {
  let pending;
  let queued;
  let buffer = '';
  let closed;
  readable.setEncoding('utf8');

  const fail = error => {
    closed ??= error;
    pending?.reject(closed);
  };
  readable.on('data', chunk => {
    if (closed) return;
    buffer += chunk;
    if (buffer.length > 8_000_000) {
      fail(new Error('本地执行器应答过长'));
      readable.destroy();
      return;
    }
    const boundary = buffer.indexOf('\n');
    if (boundary < 0) return;
    const line = buffer.slice(0, boundary).replace(/\r$/, '');
    buffer = buffer.slice(boundary + 1);
    if (queued !== undefined || buffer.includes('\n')) {
      fail(new Error('本地执行器返回了多余应答'));
      readable.destroy();
      return;
    }
    if (pending) pending.resolve(line);
    else queued = line;
  });
  readable.on('error', fail);
  if (writable !== readable) writable.on('error', fail);
  readable.on('end', () => fail(new Error('本地执行器已退出')));
  readable.on('close', () => fail(new Error('本地执行器连接已关闭')));

  function receive(signal, timeoutMs) {
    signal?.throwIfAborted();
    if (closed) return Promise.reject(closed);
    if (pending) return Promise.reject(new Error('本地执行器已有请求在途'));
    if (queued !== undefined) {
      const line = queued;
      queued = undefined;
      return Promise.resolve(line);
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const waitSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        waitSignal.removeEventListener('abort', onAbort);
        pending = undefined;
        fn(value);
      };
      const onAbort = () => fail(waitSignal.reason);
      pending = { resolve: value => finish(resolve, value), reject: error => finish(reject, error) };
      waitSignal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function write(line) {
    if (closed) throw closed;
    if (typeof line !== 'string' || /[\r\n]/.test(line) || line.length > 8_000_000) throw new Error('本地执行器请求无效');
    writable.write(line + '\n');
  }

  return { receive, write, fail };
}
