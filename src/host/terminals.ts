import { randomUUID } from 'node:crypto';
import { chmodSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { BEAD_ID } from '../core/create-bead.ts';
import { SESSION_ID, TERMINAL_MODES, validCols, validRows } from '../core/naming.ts';
import { CHAT_MODES, chatKey, isChatTarget, manageArgs } from '../core/chats.ts';
import { ANSI } from './ansi.ts';
import { plainLine } from '../core/news.ts';
import { IdleWatch } from './idle.ts';
import { Ring } from './ring.ts';
import { MAX_INPUT_BYTES, TerminalBusyError, TerminalInputError, TerminalLimitError, oneLine, type IdleRequest, type TerminalInfo, type TerminalTarget } from './terminal-api.ts';

export type PtyProcess = {
  /** The child's process id. 0 until it is known: on Windows node-pty starts the process a moment after spawn. */
  pid: number;
  /** Call `cb` once with the pid when it becomes known after the spawn. Absent when it is always known at once. */
  onPid?(cb: (pid: number) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
};

export type SpawnPty = (
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number },
) => PtyProcess;

// The shared shapes live in terminal-api.ts, which clients import without loading node-pty.
export { MAX_INPUT_BYTES, TerminalBusyError, TerminalInputError, TerminalLimitError, oneLine, type TerminalInfo, type TerminalMode } from './terminal-api.ts';

const MAX_EXITED_KEPT = 20;
const MODES: readonly string[] = TERMINAL_MODES;
const DEFAULT_RING_BYTES = 1024 * 1024;
const DEFAULT_KEEP_EXITED_MS = 10 * 60 * 1000;
/** What Claude Code shows when the next Ctrl+C quits it. */
const QUIT_PROMPT = /again to exit/i;
/** How long each Ctrl+C of typeQuit waits for QUIT_PROMPT or the exit before the next press. */
const QUIT_STEP_MS = 700;
/** The most Ctrl+C typeQuit sends before it leaves the session to End host's grace and close. */
const QUIT_PRESSES = 6;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
/** How often the adapter looks for a pid that node-pty did not have at spawn. */
const PID_POLL_MS = 20;

/**
 * On Windows, node-pty 1.2.0-beta.19 (as 1.1.0 before it) frees the conout worker thread and the pseudoconsole only inside
 * `kill()`. A child that exits on its own would keep the event loop alive and leave one conhost
 * behind. Calling `kill()` after the exit is wrong: it forks a helper against a dead pid and later
 * calls `process.kill` on a pid Windows may have reused. So we do the same two release steps here.
 *
 * These are private fields of node-pty 1.2.0-beta.19 (`_agent._conoutSocketWorker`, `_agent._ptyNative`,
 * `_agent._pty`, `_agent._useConptyDll`), used because the package has no public dispose on Windows.
 * This is safe only because the version is pinned exactly. Re-check on any version change.
 * If a field is missing, do nothing rather than throw.
 */
function releaseWindowsConsole(p: unknown): void {
  if (process.platform !== 'win32') return;
  const agent = (p as { _agent?: Record<string, unknown> })._agent;
  if (!agent) return;
  try {
    const worker = agent._conoutSocketWorker as { dispose?: () => void } | undefined;
    if (worker && typeof worker.dispose === 'function') worker.dispose();
  } catch {
    // Already released.
  }
  try {
    const native = agent._ptyNative as { kill?: (pty: unknown, useConptyDll: boolean) => void } | undefined;
    if (native && typeof native.kill === 'function' && agent._pty !== undefined) {
      native.kill(agent._pty, agent._useConptyDll === true);
    }
  } catch {
    // Already closed.
  }
}

/** The file calls `ensureSpawnHelperExecutable` makes: a file's mode (`undefined` when it is missing) and chmod. */
export type HelperFs = {
  mode(file: string): number | undefined;
  chmod(file: string, mode: number): void;
};

const realHelperFs: HelperFs = {
  mode: (file) => statSync(file, { throwIfNoEntry: false })?.mode,
  chmod: (file, mode) => chmodSync(file, mode),
};

/**
 * node-pty 1.1.0 ships its macOS `spawn-helper` without the execute bit, so every spawn fails with
 * `posix_spawnp failed`. Add the execute bits to each `spawn-helper` node-pty may use (the folders its
 * native loader tries), keeping the other mode bits. Only on darwin, where the helper is used.
 * Returns a one-line error naming the helper when it cannot be checked or fixed; never throws.
 */
export function ensureSpawnHelperExecutable(
  platform: NodeJS.Platform,
  arch: string,
  ptyDir: string,
  fs: HelperFs,
): string | undefined {
  if (platform !== 'darwin') return undefined;
  const dirs = [join('build', 'Release'), join('build', 'Debug'), join('prebuilds', `darwin-${arch}`)];
  for (const dir of dirs) {
    const file = join(ptyDir, dir, 'spawn-helper');
    try {
      const mode = fs.mode(file);
      if (mode === undefined || (mode & 0o111) === 0o111) continue;
      fs.chmod(file, (mode & 0o7777) | 0o111);
    } catch (e) {
      return `node-pty spawn-helper is not executable: ${file} (${oneLine(e)})`;
    }
  }
  return undefined;
}

export type LoadNodePtyDeps = { platform?: NodeJS.Platform; arch?: string; fs?: HelperFs };

/** Load `node-pty` on first use. Never throws: a missing or broken module returns `{ error }`. */
export async function loadNodePty(deps: LoadNodePtyDeps = {}): Promise<{ spawn: SpawnPty } | { error: string }> {
  try {
    const mod = (await import('node-pty')) as unknown as Record<string, unknown> & { default?: Record<string, unknown> };
    const platform = deps.platform ?? process.platform;
    if (platform === 'darwin') {
      const ptyDir = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
      const helperError = ensureSpawnHelperExecutable(platform, deps.arch ?? process.arch, ptyDir, deps.fs ?? realHelperFs);
      if (helperError) return { error: helperError };
    }
    const spawn = (mod.spawn ?? mod.default?.spawn) as
      | ((file: string, args: string[], opts: Record<string, unknown>) => PtyProcess)
      | undefined;
    if (typeof spawn !== 'function') return { error: 'node-pty has no spawn function' };
    return {
      spawn: (file, args, opts) => {
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(opts.env)) if (typeof v === 'string') env[k] = v;
        const p = spawn(file, args, { name: 'xterm-256color', cols: opts.cols, rows: opts.rows, cwd: opts.cwd, env });
        let exited = false;
        let killed = false;
        // Release the Windows console of a child that ended on its own, once and quietly.
        p.onExit(() => {
          exited = true;
          if (!killed) releaseWindowsConsole(p);
        });
        // On Windows, node-pty from 1.2.0 starts the process only once its output worker is connected, so the pid
        // is 0 when spawn returns. It has no public event for that moment: look until it is there, or the child ends.
        const pidCbs: ((pid: number) => void)[] = [];
        if (!(p.pid > 0)) {
          const look = setInterval(() => {
            if (exited || killed) return clearInterval(look);
            if (!(p.pid > 0)) return;
            clearInterval(look);
            for (const cb of pidCbs.splice(0)) cb(p.pid);
          }, PID_POLL_MS);
          look.unref?.();
        }
        return {
          get pid() {
            return p.pid > 0 ? p.pid : 0;
          },
          onPid: (cb) => void pidCbs.push(cb),
          write: (d) => p.write(d),
          resize: (c, r) => p.resize(c, r),
          kill: () => {
            // Never kill a dead pid: node-pty would fork a helper against it and may kill a reused pid.
            if (exited) return;
            if (killed) {
              // The first kill did not take: end the child itself. Still before its exit, so the pid is its own.
              try {
                if (p.pid > 0) process.kill(p.pid);
              } catch {
                // Already gone.
              }
              return;
            }
            killed = true;
            p.kill();
          },
          onData: (cb) => void p.onData(cb),
          onExit: (cb) => void p.onExit((e: { exitCode: number }) => cb({ exitCode: e.exitCode })),
        };
      },
    };
  } catch (e) {
    return { error: oneLine(e) };
  }
}

type Listener = { onData: (chunk: Buffer) => void; onExit: (code: number) => void };

type Entry = {
  info: TerminalInfo;
  pty: PtyProcess;
  ring: Ring;
  idle: IdleWatch;
  listeners: Set<Listener>;
  killing: boolean;
  /** The Claude session the terminal runs: the resumed one, or the new one's id made by `start`. */
  sessionId: string;
  /** onEnded has been called for this terminal. */
  endReported: boolean;
  exitedAtMs?: number;
};

/** What `onEnded` is told about a terminal that ended. */
export type EndedTerminal = { beadId: string; chat?: string; startedAt: string; sessionId: string; /** By a fault of its own, not by a stop. */ failed?: true };

/**
 * Exit codes of a session that somebody ended: it quit, or a hang-up, a Ctrl+C or a plain kill ended it. The last three are
 * of Windows: a Ctrl+C, and the end of the login. Any other code of a session that nobody asked to stop is a failure (ADR 0059).
 */
const STOPPED_CODES: readonly number[] = [0, 129, 130, 143, 0xc000013a, 0xc000013a | 0, 0x40010004];

/** What `start` returns: the terminal and the Claude session it runs. */
export type StartedTerminal = TerminalInfo & { sessionId: string };

/** A live terminal as the host's journal records it. */
export type LiveSession = { terminalId: string; sessionId: string; beadId: string; chat?: string; startedAt: string; pid: number };

const ownerOf = (i: TerminalInfo): { beadId: string; chat?: string } => (i.chat === undefined ? { beadId: i.beadId } : { beadId: i.beadId, chat: i.chat });

/** Whether `dir` is an absolute path, with no `..` part, to an existing folder. */
function usableFolder(dir: unknown): boolean {
  if (typeof dir !== 'string' || !isAbsolute(dir)) return false;
  if (dir.split(/[\\/]/).includes('..')) return false;
  try {
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

export class Terminals {
  readonly #o: {
    spawn: SpawnPty;
    nodePath: string;
    cliPath: string;
    ringBytes: number;
    keepExitedMs: number;
    now: () => number;
    env: NodeJS.ProcessEnv;
    onEnded?: (t: EndedTerminal) => void;
    onExited?: (t: EndedTerminal) => void;
    onPidKnown?: () => void;
  };
  readonly #entries = new Map<string, Entry>();
  /** The host ends: every exit from here on was asked for. */
  #quitting = false;
  #maxSessions: number;

  constructor(o: {
    spawn: SpawnPty;
    nodePath: string;
    cliPath: string;
    maxSessions: number;
    ringBytes?: number;
    keepExitedMs?: number;
    now?: () => number;
    env?: NodeJS.ProcessEnv;
    /** Called once per terminal when it exits, or when killAll stops it (the exit may never be seen). */
    onEnded?: (t: EndedTerminal) => void;
    /** Called once per terminal when its process has exited, after onEnded. A killAll does not call it. */
    onExited?: (t: EndedTerminal) => void;
    /** Called when a live terminal's pid becomes known after its start: `liveSessions` has it from then on. */
    onPidKnown?: () => void;
  }) {
    this.#o = {
      spawn: o.spawn,
      nodePath: o.nodePath,
      cliPath: o.cliPath,
      ringBytes: o.ringBytes ?? DEFAULT_RING_BYTES,
      keepExitedMs: o.keepExitedMs ?? DEFAULT_KEEP_EXITED_MS,
      now: o.now ?? Date.now,
      env: o.env ?? process.env,
      onEnded: o.onEnded,
      onExited: o.onExited,
      onPidKnown: o.onPidKnown,
    };
    this.#maxSessions = o.maxSessions;
  }

  /** Change the live terminal limit; it applies from the next start. Throws, keeping the last limit, unless `n` is a positive whole number. */
  setMaxSessions(n: number): void {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new Error(`the session limit must be a positive whole number, got ${String(n)}`);
    this.#maxSessions = n;
  }

  #ended(e: Entry): EndedTerminal {
    const failed = e.info.exited !== undefined && !e.killing && !this.#quitting && !STOPPED_CODES.includes(e.info.exited.code);
    return { ...ownerOf(e.info), startedAt: e.info.startedAt, sessionId: e.sessionId, ...(failed ? { failed: true as const } : {}) };
  }

  /** Tell `onEnded` about the terminal, once. A throw is reported and does not stop the caller. */
  #reportEnded(e: Entry): void {
    if (e.endReported || !this.#o.onEnded) return;
    e.endReported = true;
    try {
      this.#o.onEnded(this.#ended(e));
    } catch (err) {
      console.error(`strand: recording the end of a terminal failed: ${oneLine(err)}`);
    }
  }

  /** Tell `onExited` the process is gone. Called from the exit event only, so once. */
  #reportExited(e: Entry): void {
    if (!this.#o.onExited) return;
    try {
      this.#o.onExited(this.#ended(e));
    } catch (err) {
      console.error(`strand: handling the exit of a terminal failed: ${oneLine(err)}`);
    }
  }

  /** Drop exited terminals older than `keepExitedMs`. No timer: called on every public entry point. */
  #purge(): void {
    const now = this.#o.now();
    for (const [id, e] of this.#entries) {
      if (e.exitedAtMs !== undefined && now - e.exitedAtMs >= this.#o.keepExitedMs) this.#entries.delete(id);
    }
  }

  /** Keep at most MAX_EXITED_KEPT exited entries, dropping the oldest exits first. */
  #trimExited(): void {
    const exited = [...this.#entries.values()].filter((e) => e.exitedAtMs !== undefined);
    if (exited.length <= MAX_EXITED_KEPT) return;
    exited.sort((a, b) => a.exitedAtMs! - b.exitedAtMs!);
    for (const e of exited.slice(0, exited.length - MAX_EXITED_KEPT)) this.#entries.delete(e.info.id);
  }

  #live(id: string): Entry | undefined {
    this.#purge();
    const e = this.#entries.get(id);
    return e && !e.info.exited ? e : undefined;
  }

  #liveEntries(): Entry[] {
    this.#purge();
    return [...this.#entries.values()].filter((e) => !e.info.exited);
  }

  #snapshot(e: Entry): TerminalInfo {
    return e.info.exited ? { ...e.info, exited: { ...e.info.exited } } : { ...e.info };
  }

  /**
   * Start `strand work` for a bead, or `strand manage` for a manager chat, in `cwd`, which must be an absolute path to an existing folder.
   * `env` is merged over the child's environment (the host's per-session variables).
   */
  start(o: TerminalTarget & {
    cwd: string;
    sessionId?: string;
    cols?: number;
    rows?: number;
    env?: Record<string, string>;
  }): StartedTerminal {
    const args = [this.#o.cliPath];
    let owner: { beadId: string; chat?: string };
    if (o.chat !== undefined) {
      if (!isChatTarget(o.chat)) throw new TerminalInputError('invalid chat');
      if (!(CHAT_MODES as readonly string[]).includes(o.mode)) throw new TerminalInputError('invalid mode');
      owner = { beadId: chatKey(o.chat.scope), chat: o.chat.scope };
      args.push('manage', ...manageArgs(o.chat));
    } else {
      if (typeof o.beadId !== 'string' || !BEAD_ID.test(o.beadId)) throw new TerminalInputError('invalid bead id');
      if (!MODES.includes(o.mode)) throw new TerminalInputError('invalid mode');
      owner = { beadId: o.beadId };
      args.push('work', o.beadId);
    }
    let sessionId: string;
    if (o.mode === 'resume') {
      if (typeof o.sessionId !== 'string' || !SESSION_ID.test(o.sessionId)) throw new TerminalInputError('invalid session id');
      sessionId = o.sessionId;
      args.push('--resume', sessionId);
    } else {
      // A new session: its id is made here, never taken from the caller, so the end can name exactly it.
      sessionId = randomUUID();
      args.push('--session-id', sessionId);
      if (o.mode === 'specify') args.push('--specify');
    }
    if (!usableFolder(o.cwd)) throw new TerminalInputError('invalid folder');
    const live = this.#liveEntries();
    if (live.some((e) => e.info.beadId === owner.beadId)) throw new TerminalBusyError(owner.chat === undefined ? 'bead' : 'chat');
    if (live.length >= this.#maxSessions) throw new TerminalLimitError(this.#maxSessions);

    const cols = o.cols !== undefined && validCols(o.cols) ? o.cols : DEFAULT_COLS;
    const rows = o.rows !== undefined && validRows(o.rows) ? o.rows : DEFAULT_ROWS;
    // STRAND_SESSION_ID: the session's hooks and message bridge name it in the session handshake (RFC 0005
    // section 8). Claude's own id can change within the process (`/clear`); this one is what the token belongs to.
    const env = { ...childEnv(this.#o.env), ...o.env, STRAND_SESSION_ID: sessionId };
    const pty = this.#o.spawn(this.#o.nodePath, args, { cwd: o.cwd, env, cols, rows });
    const entry: Entry = {
      info: { id: randomUUID(), ...owner, mode: o.mode, startedAt: new Date(this.#o.now()).toISOString() },
      pty,
      ring: new Ring(this.#o.ringBytes),
      idle: new IdleWatch(),
      listeners: new Set(),
      killing: false,
      sessionId,
      endReported: false,
    };
    // A new run of this bead or chat replaces its earlier, finished ones.
    for (const [id, e] of this.#entries) {
      if (e.info.beadId === owner.beadId && e.info.exited) this.#entries.delete(id);
    }
    this.#entries.set(entry.info.id, entry);

    pty.onPid?.(() => {
      if (entry.info.exited) return;
      try {
        this.#o.onPidKnown?.();
      } catch (err) {
        console.error(`strand: recording a terminal's pid failed: ${oneLine(err)}`);
      }
    });
    pty.onData((d) => {
      const chunk = Buffer.from(d, 'utf8');
      entry.ring.push(chunk);
      entry.idle.output(d, this.#o.now());
      for (const l of [...entry.listeners]) {
        try {
          l.onData(chunk);
        } catch (err) {
          // A broken listener (a closed socket) must not stop the others or the terminal.
          // Detach it so it is not called again, and say so once.
          entry.listeners.delete(l);
          reportListener(err);
        }
      }
    });
    pty.onExit(({ exitCode }) => {
      if (entry.info.exited) return;
      const now = this.#o.now();
      entry.exitedAtMs = now;
      entry.info.exited = { code: exitCode, at: new Date(now).toISOString() };
      const listeners = [...entry.listeners];
      entry.listeners.clear();
      for (const l of listeners) {
        try {
          l.onExit(exitCode);
        } catch (err) {
          reportListener(err);
        }
      }
      this.#reportEnded(entry);
      this.#reportExited(entry);
      this.#trimExited();
    });
    return { ...this.#snapshot(entry), sessionId };
  }

  /** Every live terminal with its session id and process id. */
  liveSessions(): LiveSession[] {
    return this.#liveEntries().map((e) => ({
      terminalId: e.info.id,
      sessionId: e.sessionId,
      ...ownerOf(e.info),
      startedAt: e.info.startedAt,
      pid: e.pty.pid,
    }));
  }

  list(): TerminalInfo[] {
    this.#purge();
    return [...this.#entries.values()].map((e) => this.#snapshot(e));
  }

  get(id: string): TerminalInfo | undefined {
    this.#purge();
    const e = this.#entries.get(id);
    return e ? this.#snapshot(e) : undefined;
  }

  liveFor(beadId: string): TerminalInfo | undefined {
    const e = this.#liveEntries().find((x) => x.info.beadId === beadId);
    return e ? this.#snapshot(e) : undefined;
  }

  attach(
    id: string,
    onData: (chunk: Buffer) => void,
    onExit: (code: number) => void,
  ): { scrollback: Buffer; detach(): void } | undefined {
    this.#purge();
    const e = this.#entries.get(id);
    if (!e) return undefined;
    const scrollback = e.ring.snapshot();
    if (e.info.exited) {
      // Already over: tell the caller now and keep nothing, so there is nothing to leak.
      const code = e.info.exited.code;
      try {
        onExit(code);
      } catch (err) {
        reportListener(err);
      }
      return { scrollback, detach() {} };
    }
    const listener: Listener = { onData, onExit };
    e.listeners.add(listener);
    return {
      scrollback,
      detach() {
        e.listeners.delete(listener);
      },
    };
  }

  write(id: string, data: string): boolean {
    if (Buffer.byteLength(data, 'utf8') > MAX_INPUT_BYTES) throw new TerminalInputError('input too large');
    const e = this.#live(id);
    if (!e) return false;
    e.idle.input(data, this.#o.now());
    return safely(() => e.pty.write(data));
  }

  resize(id: string, cols: number, rows: number): boolean {
    if (!validCols(cols) || !validRows(rows)) return false;
    const e = this.#live(id);
    if (!e) return false;
    return safely(() => e.pty.resize(cols, rows));
  }

  /**
   * Ask the process to stop and return at once. The terminal stays live until its exit event arrives.
   * A second call before the exit asks again (the adapter then ends the process by pid).
   */
  kill(id: string): boolean {
    const e = this.#live(id);
    if (!e) return false;
    e.killing = true;
    return safely(() => e.pty.kill());
  }

  /**
   * Ask every live session to quit as the engineer would, with Ctrl+C. Each press first takes away a layer (a running
   * turn, a dialog, unsent text); once Claude Code shows "Press Ctrl-C again to exit", one more press quits it, and it
   * cleans up and runs its SessionEnd hooks. So this presses, waits up to `stepMs` for that line or the exit, and
   * presses again, at most QUIT_PRESSES times, and never presses after the quitting one. For Windows, where a
   * terminal's kill ends its processes at once. Returns how many terminals were asked.
   */
  async typeQuit(stepMs = QUIT_STEP_MS): Promise<number> {
    this.#quitting = true;
    const live = this.#liveEntries();
    await Promise.all(live.map((e) => this.#quitOne(e, stepMs)));
    return live.length;
  }

  async #quitOne(e: Entry, stepMs: number): Promise<void> {
    let text = '';
    let wake: (() => void) | undefined;
    const listener: Listener = {
      onData: (chunk) => {
        text = (text + chunk.toString('utf8')).slice(-4096);
        wake?.();
      },
      onExit: () => wake?.(),
    };
    const asksAgain = () => QUIT_PROMPT.test(text.replace(ANSI, ''));
    e.listeners.add(listener);
    try {
      for (let i = 0; i < QUIT_PRESSES && !e.info.exited; i++) {
        text = '';
        if (!safely(() => e.pty.write('\x03'))) return;
        const end = Date.now() + stepMs;
        while (!e.info.exited && !asksAgain() && Date.now() < end) {
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, end - Date.now()).unref?.();
          });
        }
        if (e.info.exited) return;
        if (asksAgain()) {
          safely(() => e.pty.write('\x03'));
          return;
        }
      }
    } finally {
      wake = undefined;
      e.listeners.delete(listener);
    }
  }

  /** Type a line into every live terminal of the bead. Control characters are removed first. */
  typeLine(beadId: string, text: string): number {
    if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) throw new TerminalInputError('input too large');
    // A line break or tab becomes one space, so words do not join and no second line is submitted.
    const clean = text.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
    let n = 0;
    for (const e of this.#liveEntries()) {
      if (e.info.beadId === beadId && this.#typeInto(e, clean)) n++;
    }
    return n;
  }

  #typeInto(e: Entry, line: string): boolean {
    const now = this.#o.now();
    // Until a prompt follows it, this Enter proves nothing, as the engineer's own.
    e.idle.input(line, now);
    e.idle.input('\r', now);
    return safely(() => e.pty.write(line + '\r'));
  }

  /**
   * Type a line into the terminal of a session, only when Claude waits at an empty prompt (ADR 0057). The look and the
   * write are one step, so no key can come between them. With no text it only looks. Returns why not, or undefined.
   */
  typeIdle(o: IdleRequest): string | undefined {
    if (o.text !== undefined && !plainLine(o.text)) throw new TerminalInputError('not a plain line');
    const e = this.#runs(o.sessions);
    if (!e || e.info.exited || e.killing || e.info.chat !== undefined) return 'no such session';
    if (!o.beadIds.includes(e.info.beadId)) return 'another bead';
    const why = e.idle.refusal(o, this.#o.now());
    if (why !== undefined || o.text === undefined) return why;
    return this.#typeInto(e, o.text) ? undefined : 'the terminal took nothing';
  }

  /**
   * The terminal that runs the first of `sessions`: the newest one that began with that session, else with the one it took
   * over from, and so on. One that ended a moment ago counts, so an older one is not taken for it.
   */
  #runs(sessions: IdleRequest['sessions']): Entry | undefined {
    this.#purge();
    for (const { sessionId, before } of sessions) {
      const hits = [...this.#entries.values()].filter((e) => e.sessionId === sessionId && (before === undefined || Date.parse(e.info.startedAt) <= before));
      if (hits.length > 0) return hits.sort((a, b) => a.info.startedAt.localeCompare(b.info.startedAt)).at(-1);
    }
    return undefined;
  }

  /** Stop every live terminal. Each is reported ended first: the server may be gone before its exit event. */
  killAll(): void {
    for (const e of this.#liveEntries()) {
      this.#reportEnded(e);
      if (e.killing) continue;
      e.killing = true;
      safely(() => e.pty.kill());
    }
  }
}

/**
 * Variables that mark the cockpit's own process as running inside a Claude Code session. A cockpit started
 * from one would pass them on, and Claude Code may then refuse to start in the terminal.
 */
const SESSION_MARKERS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'];

/** The environment for `strand work` and `strand manage`: the cockpit's own, less the session markers. Names compare in any case (Windows). */
function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!SESSION_MARKERS.includes(k.toUpperCase())) out[k] = v;
  return out;
}

function reportListener(err: unknown): void {
  console.error(`strand: terminal listener failed and was detached: ${oneLine(err)}`);
}

/** Run a call on a process that may have just died. A throw means the call did not happen. */
function safely(fn: () => void): boolean {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
}
