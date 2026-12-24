import { existsSync, statSync } from 'node:fs';
import { spawn as spawnPlain } from 'node:child_process';
import spawn from 'cross-spawn';

export interface RunOptions {
  cwd?: string;
  input?: string;
  env?: Record<string, string>;
  /** Kill the child and reject with `<cmd> did not answer within <s> s` when it runs longer than this. */
  timeoutMs?: number;
  /** The child's whole environment, not merged over `process.env` (an installer must not inherit tokens). Wins over `env`. */
  exactEnv?: Record<string, string>;
  /** Kill the child and reject with an OutputLimitError when its stdout grows past this many characters. */
  maxOutput?: number;
  /** Called with each chunk of stdout and stderr as it arrives. */
  onOutput?: (chunk: string) => void;
  /** How stdout is read (default utf8). `latin1` keeps every byte, one character each. */
  encoding?: 'utf8' | 'latin1';
  /** Called with the child's pid once it runs, for a caller that may have to end it. On POSIX it leads its own process group. */
  onSpawn?: (pid: number) => void;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** What to do when a tool is missing. */
export const installHint = (tool: string): string => `Install ${tool} and make sure it is on PATH.`;

export class ToolMissingError extends Error {
  tool: string;
  hint: string;
  constructor(tool: string, hint: string, message?: string) {
    super(message ?? `${tool} was not found. ${hint}`);
    this.name = 'ToolMissingError';
    this.tool = tool;
    this.hint = hint;
  }
}

/** The child printed more than `maxOutput`. */
export class OutputLimitError extends Error {
  constructor(cmd: string, max: number) {
    super(`${cmd} printed more than ${max} characters.`);
    this.name = 'OutputLimitError';
  }
}

/**
 * Kill a process and everything it started. Does not wait for the kill to finish.
 * Returns the pending SIGKILL timer on POSIX so the caller can cancel it once the child has closed.
 */
function killTree(pid: number | undefined, fallback: () => void): NodeJS.Timeout | undefined {
  if (pid === undefined) {
    fallback();
    return undefined;
  }
  if (process.platform === 'win32') {
    try {
      // Spawned directly, not through run(): run() would wait for the result and could itself time out.
      const killer = spawnPlain('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      killer.on('error', fallback);
      killer.unref();
    } catch {
      fallback();
    }
    return undefined;
  }
  // The child leads its own process group (see run()), so a negative pid signals the whole tree.
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      // ESRCH: the group is already gone
    }
  };
  signalGroup('SIGTERM');
  const timer = setTimeout(() => signalGroup('SIGKILL'), 500);
  timer.unref();
  return timer;
}

/**
 * Run an executable without a shell. Resolves on any exit code; rejects when the command cannot be spawned
 * or, with `timeoutMs`, when it does not exit in time (the child and its own children are killed).
 * On POSIX the child gets its own process group so the whole tree can be signalled. stdio is piped and nothing is
 * interactive, so losing terminal Ctrl-C delivery to the child is fine.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.cwd !== undefined && !(existsSync(opts.cwd) && statSync(opts.cwd).isDirectory())) {
      reject(new Error(`The folder ${opts.cwd} was not found.`));
      return;
    }
    const child = spawn(cmd, args, {
      shell: false,
      windowsHide: true,
      cwd: opts.cwd,
      env: opts.exactEnv ?? (opts.env ? { ...process.env, ...opts.env } : process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    if (child.pid !== undefined) opts.onSpawn?.(child.pid);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => {
            killTimer = killTree(child.pid, () => child.kill());
            settle(() => reject(new Error(`${cmd} did not answer within ${opts.timeoutMs! / 1000} s.`)));
          }, opts.timeoutMs)
        : undefined;
    child.stdout!.setEncoding(opts.encoding ?? 'utf8').on('data', (d: string) => {
      if (settled) return;
      stdout += d;
      if (opts.maxOutput !== undefined && stdout.length > opts.maxOutput) {
        stdout = '';
        killTimer = killTree(child.pid, () => child.kill());
        settle(() => reject(new OutputLimitError(cmd, opts.maxOutput!)));
        return;
      }
      opts.onOutput?.(d);
    });
    child.stderr!.setEncoding('utf8').on('data', (d: string) => {
      stderr += d;
      opts.onOutput?.(d);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      settle(() => {
        if (err.code === 'ENOENT') {
          reject(new ToolMissingError(cmd, installHint(cmd)));
        } else {
          reject(err);
        }
      });
    });
    child.on('close', (code) => {
      if (killTimer) clearTimeout(killTimer);
      settle(() => resolve({ code: code ?? 1, stdout, stderr }));
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(opts.input ?? '');
  });
}

/** Whether a process with this pid exists (EPERM means it does, owned by someone else). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
