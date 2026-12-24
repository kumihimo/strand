// How the app quits (ADR 0036): the window closes first, since the user can still say No to losing text and the page
// then needs its server; then the server; then the app. Each step has a limit, so a quit the user did not refuse always
// ends: a page that hangs or a server that does not close cannot hold it. Pure, so the tests run it without Electron.

/** What main gives it. `win` is the open window; `closeServer` is undefined until the server listens. */
export type QuitDeps = {
  win: () => { close(): void; destroy(): void } | undefined;
  closeServer: () => (() => Promise<void>) | undefined;
  quit: () => void;
  /** End the process without asking anything more. */
  exit: () => void;
  /** Start the app again once this one has ended. */
  relaunch: () => void;
  after: (ms: number, fn: () => void) => () => void;
  log: (line: string) => void;
};

/**
 * A page answers a close in milliseconds. Chromium closes one that is busy after about a second, without its question.
 * This is for one that Chromium keeps: by now it hangs, and closes with what it held.
 */
export const PAGE_MS = 5_000;
/** More than the server's own limit for requests in flight (`CLOSE_MS` in src/cockpit/app-server.ts). */
export const SERVER_MS = 8_000;
/** From the last `quit` to the end of the process. */
export const EXIT_MS = 3_000;

/**
 * How long after a No another quit or close still does nothing. One that came while the question was open runs right after
 * it, before Chromium has settled the No, and would close the window without a question.
 */
export const SETTLE_MS = 500;

export type Quit = {
  /** For `before-quit`. True: the quit goes on now. False: it is held, and comes again by itself. */
  goesOn(): boolean;
  /** For the window's `close`, first: it is the user's, no quit is under way, and `tray` can keep the app. Then the window only hides. */
  stays(tray: () => boolean): boolean;
  /** For the window's `close`: its page may still ask, or hang. False: it asks now, so this close does not go on. */
  closing(): boolean;
  /** The page asks, and the user takes as long as they like. Another quit or close does nothing until just after the answer. */
  asking(): void;
  /** No: nothing is quitting any more. Yes to a close: the page has as long again. */
  answered(a: { yes: boolean; closing: boolean }): void;
  /** For the window's `closed`. */
  closed(): void;
  /** The server is closing or closed: no new window can use it. */
  ending(): boolean;
  /** The user started the app again. True when it is ending: it then starts again after that, once. */
  launchedAgain(): boolean;
};

export function quitOf(d: QuitDeps): Quit {
  let quitting = false;
  let asked = false;
  let settle = () => {};
  let again = false;
  let server: 'open' | 'closing' | 'closed' = 'open';
  let stop = () => {};
  const waitForPage = () => {
    stop();
    stop = d.after(PAGE_MS, () => {
      d.log('the page did not answer, so its window was closed');
      d.win()?.destroy();
    });
  };
  const ended = () => {
    if (server === 'closed') return;
    server = 'closed';
    d.after(EXIT_MS, d.exit);
    d.quit();
  };
  return {
    goesOn() {
      const close = d.closeServer();
      if (!close || server === 'closed') return true;
      const w = d.win();
      if (asked) return false;
      if (w) {
        quitting = true;
        w.close();
        return false;
      }
      if (server === 'closing') return false;
      server = 'closing';
      const late = d.after(SERVER_MS, () => {
        d.log('the cockpit server did not close in time');
        ended();
      });
      close()
        .catch((e: unknown) => d.log(`could not close the cockpit server: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          late();
          ended();
        });
      return false;
    },
    stays: (tray) => !quitting && !asked && server === 'open' && d.closeServer() !== undefined && tray(),
    closing() {
      if (!asked) waitForPage();
      return !asked;
    },
    asking() {
      stop();
      settle();
      asked = true;
    },
    answered({ yes, closing }) {
      stop();
      if (yes) {
        asked = false;
        if (closing) waitForPage();
        return;
      }
      quitting = false;
      settle = d.after(SETTLE_MS, () => (asked = false));
    },
    closed() {
      stop();
      if (quitting) d.quit();
    },
    ending: () => server !== 'open',
    launchedAgain() {
      if (server === 'open') return false;
      if (!again) d.relaunch();
      again = true;
      return true;
    },
  };
}
