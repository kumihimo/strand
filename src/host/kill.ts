// Kill a process with everything it started (RFC 0005 section 6): End host's last step, and the kill of a hung host.
import { spawn } from 'node:child_process';
import { run, type RunOptions, type RunResult } from '../core/exec.ts';
import { oneLine } from './terminal-api.ts';

/** How long taskkill may take. */
const TASKKILL_MS = 5000;

/** What `killTree` calls; tests inject them. */
export type KillDeps = {
  platform?: NodeJS.Platform;
  run?: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  log?: (line: string) => void;
  /** Do not wait for taskkill, and let it outlive this process (the host is exiting). */
  noWait?: boolean;
  spawn?: typeof spawn;
};

/**
 * Kill process `pid` and its tree. win32: `taskkill /T /F`, which follows the parent links. linux and darwin:
 * SIGKILL to the process group `pid` leads (a pty child and a detached host each lead their own), else to the
 * pid. Refuses pid 1 and below and this process. Never throws; a failure is logged.
 */
export async function killTree(pid: number, deps: KillDeps = {}): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const log = deps.log ?? (() => {});
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
    log(`refusing to kill process ${pid}`);
    return;
  }
  if (platform === 'win32') {
    if (deps.noWait) {
      // Detached: libuv puts other children in a job that ends with this process, and the caller is about to exit.
      try {
        const child = (deps.spawn ?? spawn)('taskkill', ['/PID', String(pid), '/T', '/F'], { detached: true, windowsHide: true, stdio: 'ignore', shell: false });
        child.on('error', (e) => log(`taskkill of process ${pid} failed: ${oneLine(e)}`));
        child.unref();
      } catch (e) {
        log(`taskkill of process ${pid} failed: ${oneLine(e)}`);
      }
      return;
    }
    try {
      const r = await (deps.run ?? run)('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: TASKKILL_MS });
      if (r.code !== 0) log(`taskkill of process ${pid} exited ${r.code}: ${oneLine(r.stderr || r.stdout)}`);
    } catch (e) {
      log(`taskkill of process ${pid} failed: ${oneLine(e)}`);
    }
    return;
  }
  const kill = deps.kill ?? ((p: number, s: NodeJS.Signals) => process.kill(p, s));
  try {
    kill(-pid, 'SIGKILL');
  } catch {
    // Not a group leader, or already gone: the pid alone.
    try {
      kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}
