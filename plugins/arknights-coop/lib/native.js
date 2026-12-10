import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../native/window.ps1', import.meta.url));

export async function readNativeWindow(action, signal) {
  if (process.platform !== 'win32') return { status: 'unsupported-os' };
  const { stdout } = await exec('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, action
  ], { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024, signal });
  return JSON.parse(stdout);
}
