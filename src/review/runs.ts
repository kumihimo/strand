// Starting reviews from the app and the TUI (ADR 0058). Each is `strand review start` in a process of its own, which ends
// when this one does: it reads a pipe that closes with us, also when we crash. So a review never outlives what shows it.
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { RunTier } from '../core/review.ts';
import { plainText } from '../core/review.ts';
import { resolveTool } from '../core/vendor.ts';
import { killTree } from '../host/kill.ts';
import { sentence } from '../core/names.ts';

/** Printed by a review once everything was checked and its agents start. */
export const STARTED = 'review started';
/** The checks before that read Git, Beads and the version of Claude Code. */
const START_MS = 120_000;
/** A review that is told to end kills its agents, removes its folder and writes why. */
export const CLOSE_MS = 4_000;

export type ReviewRunsOptions = {
  /** The folder with `src/cli/strand.ts`. */
  root: string;
  /** The Node that runs it; the bundled one, else this one. Inside Electron, a dev run must name one. */
  node?: string;
  env: NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
};

export class ReviewRuns {
  readonly #o: ReviewRunsOptions;
  readonly #running = new Set<ChildProcess>();
  #closed = false;

  constructor(o: ReviewRunsOptions) {
    this.#o = o;
  }

  /** Start a review. Settles once its agents start; rejects with why it did not. */
  start(id: string, tier: RunTier, head?: string): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('Strand is closing'));
    // An app that was started from a Claude session is the engineer's all the same.
    const { CLAUDECODE: _, ...env } = this.#o.env;
    const args = [path.join(this.#o.root, 'src', 'cli', 'strand.ts'), 'review', 'start', id, '--tier', tier, '--with-parent', ...(head ? ['--head', head] : [])];
    // detached: on Windows another child would be killed with us at once, before it has ended its agents.
    const bundled = resolveTool('node', { root: this.#o.root });
    const node = this.#o.node ?? (bundled.bundled ? bundled.cmd : process.execPath);
    const child = (this.#o.spawn ?? nodeSpawn)(node, args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true, shell: false });
    this.#running.add(child);
    child.stdin!.on('error', () => {});
    return new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.stdin!.end();
        reject(new Error('The review did not start in time. Start it again.'));
      }, START_MS);
      child.stdout!.setEncoding('utf8').on('data', (d: string) => {
        if (out.length < 1000) out += d;
        if (!out.includes(STARTED)) return;
        clearTimeout(timer);
        resolve();
      });
      child.stderr!.setEncoding('utf8').on('data', (d: string) => {
        if (err.length < 4000) err += d;
      });
      child.once('error', (e) => {
        clearTimeout(timer);
        this.#running.delete(child);
        reject(new Error(`The review did not start. ${sentence(plainText(e.message, 200))}`));
      });
      child.once('close', () => {
        clearTimeout(timer);
        this.#running.delete(child);
        const why = err.split(/\r?\n/).reverse().find((l) => l.startsWith('error: '));
        reject(new Error(plainText(why?.slice('error: '.length) ?? 'The review ended before it began. Start it again.', 300)));
      });
    });
  }

  /** End every review started here, and wait for that, but not for ever. */
  async close(ms = CLOSE_MS): Promise<void> {
    this.#closed = true;
    const all = [...this.#running];
    const gone = Promise.all(all.map((c) => new Promise<void>((r) => (this.#running.has(c) ? c.once('close', () => r()) : r()))));
    for (const c of all) c.stdin!.end();
    await Promise.race([gone, new Promise((r) => setTimeout(r, ms).unref())]);
    // The next start sweeps up what one of these leaves.
    await Promise.all([...this.#running].map((c) => (c.pid === undefined ? undefined : killTree(c.pid))));
  }
}
