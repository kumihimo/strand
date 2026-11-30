// The PATH of the user's interactive login shell, for an app started from a desktop launcher, Finder or the Dock.
// Such an app inherits the session's thin PATH, without the folders a shell rc adds (~/.local/bin, ~/.atuin/bin),
// so cockpit terminals, Claude Code and its hooks would not find those tools. The shell runs once at startup with
// a fixed command; on any failure the app keeps the PATH it inherited. Windows takes PATH from the registry and
// already has the full one, so no shell runs there.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export const SHELL_ENV_TIMEOUT_MS = 10_000;

export type ShellPathOptions = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Where the one line saying why the shell's PATH was not used goes. */
  log?: (line: string) => void;
};

/** The shell's PATH, or undefined when it should not or could not be read (the caller keeps the inherited PATH). */
export function resolveShellPath(opts: ShellPathOptions): Promise<string | undefined> {
  const { platform, env, timeoutMs = SHELL_ENV_TIMEOUT_MS, log = (l) => process.stderr.write(`${l}\n`) } = opts;
  if (platform === 'win32' || env.STRAND_NO_SHELL_ENV !== undefined) return Promise.resolve(undefined);
  const shell = env.SHELL || '/bin/sh';
  const mark = `__strand_${randomUUID()}__`;
  // An absolute env, so a shell whose rc breaks PATH still prints it; `;` works in sh, bash, zsh, fish and tcsh.
  const command = `echo ${mark}; /usr/bin/env; echo ${mark}`;
  return new Promise((resolve) => {
    let done = false;
    let out = '';
    const finish = (value: string | undefined, why?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (why) log(`strand: kept the inherited PATH: the login shell ${shell} ${why}`);
      resolve(value);
    };
    // detached: its own session with no controlling terminal, so an interactive shell cannot take over the
    // terminal the app was started from, and a timeout can kill the whole group.
    const child = spawn(shell, ['-i', '-l', '-c', command], { env, shell: false, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      finish(undefined, `did not answer within ${timeoutMs / 1000} s`);
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.on('error', (e) => finish(undefined, `could not be started (${e.message})`));
    child.on('close', (code) => {
      if (code !== 0) return finish(undefined, `exited with ${code}`);
      const found = pathBetween(out, mark);
      finish(found, found ? undefined : 'printed no PATH');
    });
  });
}

function pathBetween(out: string, mark: string): string | undefined {
  const start = out.indexOf(mark);
  const end = out.lastIndexOf(mark);
  if (start < 0 || end <= start) return undefined;
  const line = out.slice(start + mark.length, end).split('\n').find((l) => l.startsWith('PATH='));
  const value = line?.slice('PATH='.length).trim();
  return value || undefined;
}
