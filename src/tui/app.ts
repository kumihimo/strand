// The TUI's loop: keys and refreshes in, frames out, and the terminal always given back.
import { constants } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { KeyReader } from './keys.ts';
import { Screen, lookOf } from './screen.ts';
import type { HandOver, Source } from './source.ts';
import { initialState, update, type Effect, type Event, type State } from './state.ts';
import { render } from './views.ts';

/** The cockpit's own poll. */
export const REFRESH_MS = 15_000;
/** How long quitting waits for a write under way, so a bead is never left half approved. */
const WRITE_WAIT_MS = 25_000;
/** The same when the terminal is gone or the machine wants us gone. */
const SIGNAL_WAIT_MS = 5_000;
/** Keys that wait in the terminal come at once; this is time enough to read them. */
const DROP_MS = 60;

export type TuiOptions = {
  /** Made after the first frame is on screen: loading the read model takes longer than painting. */
  source: (err: (line: string) => void) => Promise<Source>;
  /** Run a session in this terminal and give its exit code. */
  handOver: (h: HandOver) => Promise<number>;
  env: NodeJS.ProcessEnv;
  refreshMs?: number;
};

/** Run until the engineer quits or the terminal goes; the exit code. */
export async function runTui(o: TuiOptions): Promise<number> {
  const { stdin, stdout } = process;
  const size = () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 });
  const screen = new Screen((s) => void stdout.write(s), lookOf(o.env));
  let reader = new KeyReader();
  let decoder = new StringDecoder('utf8');
  let state: State = initialState(size().cols, size().rows);
  let source: Source | undefined;
  /** A session has the terminal: nothing here reads or writes it. */
  let away = false;
  let writing: Promise<void> | undefined;
  let ending = false;
  let ended = false;
  let endAfterSession: number | undefined;
  let finish!: (code: number) => void;
  const done = new Promise<number>((resolve) => (finish = resolve));

  /* painting: at most once per turn of the loop, and never ahead of a slow line */
  let due = false;
  const paint = () => {
    if (due || ended) return;
    due = true;
    setImmediate(() => {
      due = false;
      if (ended || !screen.on) return;
      if (stdout.writableNeedDrain) return void stdout.once('drain', paint);
      screen.paint(render(state), state.cols);
      // Only what has been on screen can be answered or approved.
      const seen = update(state, { type: 'painted' }).state;
      if (seen === state) return;
      state = seen;
      paint();
    });
  };

  const dispatch = (e: Event) => {
    if (ended) return;
    const step = update(state, e);
    state = step.state;
    for (const effect of step.effects) perform(effect);
    paint();
  };

  /* reading */
  let refreshing = false;
  let again = false;
  const refresh = async (): Promise<void> => {
    if (!source || away) return;
    if (refreshing) return void (again = true);
    refreshing = true;
    dispatch({ type: 'loading' });
    try {
      dispatch({ type: 'data', data: await source.load() });
    } catch (e) {
      dispatch({ type: 'data-failed', problem: messageOf(e) });
    }
    if (state.bead) await open(state.bead.id);
    refreshing = false;
    if (again) {
      again = false;
      void refresh();
    }
  };
  let asked = 0;
  const open = async (id: string): Promise<void> => {
    if (!source) return;
    const mine = ++asked;
    try {
      const opened = await source.open(id);
      // A slower, older answer must not replace a newer one.
      if (mine === asked) dispatch({ type: 'opened', id, opened });
    } catch (e) {
      if (mine === asked) dispatch({ type: 'open-failed', id, problem: messageOf(e) });
    }
  };

  /* effects */
  const perform = (e: Effect): void => {
    // On the way out nothing new begins.
    if (ending) return;
    switch (e.do) {
      case 'refresh':
        return void refresh();
      case 'open':
        return void open(e.id);
      case 'redraw':
        return screen.clear();
      case 'suspend':
        return suspend();
      case 'quit':
        return void end(0, WRITE_WAIT_MS);
      default: {
        if (!source) return;
        const from = source;
        writing = (async () => {
          const r = await from.run(e);
          if ('args' in r) await session(r);
          else dispatch(r);
        })()
          .catch((err: unknown) => dispatch({ type: 'failed', text: messageOf(err) }))
          .finally(() => {
            writing = undefined;
            void refresh();
          });
      }
    }
  };

  /* the terminal */
  const raw = (on: boolean) => {
    try {
      stdin.setRawMode(on);
    } catch {
      // The terminal is gone.
    }
  };
  const take = () => {
    raw(true);
    stdin.resume();
    screen.enter();
  };
  const give = () => {
    screen.leave();
    stdin.pause();
    raw(false);
  };

  /** Hand the terminal to `strand work`, and take it back when that ends. */
  async function session(h: HandOver): Promise<void> {
    // The engineer quit, or a signal came, while the start was being checked: no session is left behind.
    if (ending) return;
    away = true;
    give();
    let code: number;
    let problem = '';
    try {
      code = await o.handOver(h);
    } catch (e) {
      code = 1;
      problem = `${messageOf(e)}\n`;
    }
    screen.calm();
    await dropTyped();
    if (endAfterSession === undefined && code !== 0) {
      // Its reason is on the normal screen, which the full-screen view would cover.
      stdout.write(`\n${problem}${h.what} ended with exit code ${code}. Press any key to go back to Strand.`);
      await anyKey();
      stdout.write('\n');
    }
    away = false;
    if (endAfterSession !== undefined) return void end(endAfterSession, 0);
    source?.changed();
    state = { ...state, ...size() };
    take();
    dispatch(code === 0 ? { type: 'done', text: `${h.what} ended.` } : { type: 'failed', text: `${h.what} ended with exit code ${code}.` });
  }

  let keyWaiter: (() => void) | undefined;
  const anyKey = () =>
    new Promise<void>((resolve) => {
      keyWaiter = resolve;
    }).finally(() => (keyWaiter = undefined));

  const suspend = () => {
    if (process.platform === 'win32') return dispatch({ type: 'notice', text: 'Windows has no Ctrl+Z to the shell.' });
    give();
    // The whole job, as the terminal's own Ctrl+Z does: a wrapper such as npm must stop too. The process stops inside
    // this call and goes on from here after `fg`; where nothing can stop it, it goes on at once.
    process.kill(0, 'SIGTSTP');
    take();
    dispatch({ type: 'resize', ...size() });
  };

  /* input */
  let escTimer: NodeJS.Timeout | undefined;
  let deaf = false;
  /** Read and drop what was typed for the session that ended. Before anything is shown, so a key pressed after that counts. */
  const dropTyped = async () => {
    deaf = true;
    raw(true);
    stdin.resume();
    await new Promise((resolve) => setTimeout(resolve, DROP_MS));
    deaf = false;
    reader = new KeyReader();
    decoder = new StringDecoder('utf8');
  };
  const onData = (chunk: Buffer | string) => {
    if (deaf) return;
    if (keyWaiter) return keyWaiter();
    if (away) return;
    clearTimeout(escTimer);
    for (const key of reader.push(typeof chunk === 'string' ? chunk : decoder.write(chunk))) dispatch({ type: 'key', key });
    if (reader.waitMs !== undefined) {
      escTimer = setTimeout(() => {
        for (const key of reader.flush()) dispatch({ type: 'key', key });
      }, reader.waitMs);
    }
  };
  const onResize = () => {
    if (away) return;
    screen.clear();
    dispatch({ type: 'resize', ...size() });
  };

  /* every way out */
  async function end(code: number, waitMs: number): Promise<void> {
    if (ending) return;
    ending = true;
    clearInterval(timer);
    clearTimeout(escTimer);
    if (writing && !away) {
      dispatch({ type: 'notice', text: 'Finishing the last write, then quitting.' });
      await Promise.race([writing, new Promise((r) => setTimeout(r, waitMs))]);
    }
    ended = true;
    give();
    finish(code);
  }
  /** A signal, or the terminal went away. While a session has the terminal, it ends first: launchInteractive passes the signal on. */
  const stop = (code: number) => {
    if (away) {
      endAfterSession = code;
      keyWaiter?.();
    } else void end(code, SIGNAL_WAIT_MS);
  };
  const signals: [NodeJS.Signals, () => void][] = (['SIGINT', 'SIGTERM', 'SIGHUP', process.platform === 'win32' ? 'SIGBREAK' : 'SIGQUIT'] as NodeJS.Signals[]).map((sig) => [
    sig,
    // Ctrl+C and Ctrl+\ in a session are that session's.
    () => ((sig === 'SIGINT' || sig === 'SIGQUIT') && away ? undefined : stop(128 + (constants.signals[sig] ?? 1))),
  ]);
  /** Stopped and continued from outside: the shell may have changed the terminal meanwhile. */
  const onCont = () => {
    if (away || ended || !screen.on) return;
    raw(false);
    take();
    screen.enter();
    onResize();
  };
  const hangup = () => stop(128 + 1);
  let crash: string | undefined;
  const onCrash = (e: unknown) => {
    crash ??= `error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`;
    // The session goes on; what broke is said when it ends.
    if (away) return stop(1);
    ended = true;
    give();
    restoreErrors();
    process.stderr.write(crash);
    process.exit(1);
  };
  const onExit = () => give();

  /* nothing else may write on the screen: warnings and console.error become a message */
  const realWrite = process.stderr.write;
  const warningListeners = process.listeners('warning');
  const notice = (line: string) => {
    const text = line.trim();
    if (text) dispatch({ type: 'notice', text });
  };
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (away || ended) return (realWrite as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
    notice(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  process.removeAllListeners('warning');
  const restoreErrors = () => {
    process.stderr.write = realWrite;
    for (const l of warningListeners) process.on('warning', l);
  };

  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onCrash);
  process.on('exit', onExit);
  for (const [sig, h] of signals) process.on(sig, h);
  if (process.platform !== 'win32') process.on('SIGCONT', onCont);
  stdin.on('data', onData);
  stdin.on('end', hangup);
  stdin.on('error', hangup);
  stdout.on('error', hangup);
  stdout.on('resize', onResize);

  take();
  screen.paint(render(state), state.cols);
  const timer = setInterval(() => void refresh(), o.refreshMs ?? REFRESH_MS);
  // After the frame is out: the imports below keep the loop busy.
  setImmediate(() => {
    o.source(notice).then(
      (s) => {
        source = s;
        void refresh();
      },
      (e) => dispatch({ type: 'data-failed', problem: messageOf(e) }),
    );
  });

  try {
    return await done;
  } finally {
    source?.close();
    restoreErrors();
    if (crash) process.stderr.write(crash);
    process.off('uncaughtException', onCrash);
    process.off('unhandledRejection', onCrash);
    process.off('exit', onExit);
    for (const [sig, h] of signals) process.off(sig, h);
    process.off('SIGCONT', onCont);
    stdin.off('data', onData);
    stdout.off('resize', onResize);
  }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
