import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir } from './tmp.ts';

/** git in `dir`, or an error with what it printed. */
export function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

export type Workspace = { ws: string; tracker: string; repo: string; origin: string };

/**
 * With `linked`, every workspace is reached through a link, so git, which resolves links, names each folder in another way
 * than the test does. A short Windows path (`C:\Users\RUNNER~1`) does the same.
 */
export const spelling = { linked: false };

/**
 * A workspace with an empty tracker folder and `my app` (a space on purpose) on main, pushed to a bare origin beside it.
 * Its path has a `~1`, as a short Windows path does.
 */
export function gitWorkspace(): Workspace {
  let box = tmpDir('strand-work~1-');
  if (spelling.linked) {
    const link = join(tmpDir('strand-linked-'), 'box');
    symlinkSync(box, link);
    box = link;
  }
  const ws = join(box, 'ws');
  const tracker = join(ws, 'tracker');
  const repo = join(ws, 'my app');
  const origin = join(box, 'origin.git');
  mkdirSync(tracker, { recursive: true });
  git(box, 'init', '-q', '--bare', '-b', 'main', origin);
  git(ws, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  return { ws, tracker, repo, origin };
}

/** Write a file in `dir` and commit it. */
export function commitFile(dir: string, name: string, text: string, message = name): void {
  writeFileSync(join(dir, name), text);
  git(dir, 'add', name);
  git(dir, 'commit', '-q', '-m', message);
}
