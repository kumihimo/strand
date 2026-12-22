// Reads the git commands of a bead's worktree out of their arguments (ADR 0043). Pure: args start with `git`.
import { flagValue, flagValues, positionals } from './parse.ts';

/** The value of a short flag that ends a cluster, attached or not: `-c x`, `-cx`, `-qc x`, `-am x`. */
function shortValue(args: string[], letters: string, bool: string): string[] {
  const re = new RegExp(`^-[${bool}]*[${letters}](.*)$`, 's');
  const out: string[] = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const m = re.exec(args[i]!);
    if (m) out.push(m[1] || (args[++i] ?? ''));
  }
  return out;
}

const SWITCH_VALUES = ['--conflict', '--orphan', '--pathspec-from-file'];

/** `git switch -c <name> [<start>]` or `git checkout -b <name> [<start>]`: the branch it makes. An orphan has no start to check. */
export function newBranch(args: string[]): { name: string; start?: string } | undefined {
  const sub = args[1];
  if (sub !== 'switch' && sub !== 'checkout') return undefined;
  const rest = args.slice(2);
  const [letters, bool] = sub === 'switch' ? ['cC', 'qft'] : ['bB', 'qftl'];
  const long = flagValue(rest, ['--create', '--force-create', '--orphan']);
  const name = long ?? shortValue(rest, letters!, bool!)[0];
  if (name === undefined) return undefined;
  const words = positionals(rest, SWITCH_VALUES).filter((w) => w !== name);
  return { name, start: words[0] };
}

/**
 * Where `git switch` or `git checkout` takes HEAD, making no branch: a word (a branch, a commit, or for `checkout`
 * perhaps a file), or `unknown` for no branch or the one before. Undefined when HEAD stays: other commands, and files.
 */
export function headMove(args: string[]): { to: string; mayBeFile: boolean } | 'unknown' | undefined {
  const checkout = args[1] === 'checkout';
  if ((args[1] !== 'switch' && !checkout) || newBranch(args)) return undefined;
  const end = args.indexOf('--');
  if (checkout && end >= 0 && end < args.length - 1) return undefined;
  const rest = args.slice(2).filter((a) => a !== '--');
  if (checkout && rest.some((a) => /^(-p|--patch|--ours|--theirs|--pathspec-from-file(=.*)?)$/.test(a))) return undefined;
  if (rest.some((a) => a === '-' || a === '--detach' || /^-[qft]*d/.test(a))) return 'unknown';
  const words = positionals(rest, SWITCH_VALUES);
  const to = words[0];
  if (words.length !== 1 || to === undefined || to === 'HEAD' || to === '@') return undefined; // nothing, or files
  if (rest.some((a) => /^(-[qf]*t|--track(=.*)?)$/.test(a))) return { to: to.replace(/^(refs\/)?(remotes\/)?[^/]+\//, ''), mayBeFile: false };
  if (checkout && /[*?[]/.test(to)) return undefined; // no branch name has these: a pattern of files
  return { to, mayBeFile: checkout };
}

/** What `git branch` does to a name: makes it, or renames it (`from` is absent when only the new name is given). */
export function branchChange(args: string[]): { make: string } | { rename: string; from?: string } | undefined {
  if (args[1] !== 'branch') return undefined;
  const rest = args.slice(2);
  const words = positionals(rest, ['-u', '--set-upstream-to']);
  if (rest.some((a) => /^(-[fq]*[mM]|--move)$/.test(a))) {
    const to = words.at(-1);
    return to === undefined ? undefined : { rename: to, from: words.length > 1 ? words[0] : undefined };
  }
  // With any other flag than these, `git branch` lists, deletes or describes.
  if (words.length === 0 || rest.some((a) => a.startsWith('-') && !/^(-[fqt]+|--force|--quiet|--no-track|--track(=.*)?)$/.test(a))) return undefined;
  return { make: words[0]! };
}

/** The text of every -m of `git commit` or `git merge`, also in `-am "x"` and `-m"x"`. */
export function commitMessage(args: string[]): string {
  return [...flagValues(args, ['--message']), ...shortValue(args.slice(2), 'm', 'aenpqsv')].join('\n');
}

/** What `git push` does on the remote: the branches it writes and deletes by name. `many`: it writes branches it does not name. */
export function pushedTo(args: string[]): { writes: string[]; deletes: string[]; many: boolean } {
  const rest = args.slice(2);
  const specs = positionals(rest, ['-o', '--push-option', '--receive-pack', '--exec', '--repo']).slice(1).map((s) => s.replace(/^\+/, ''));
  const only = rest.some((a) => a === '--delete' || /^-[a-z]*d/.test(a));
  const out = { writes: [] as string[], deletes: [] as string[], many: rest.some((a) => ['--all', '--branches', '--mirror'].includes(a)) };
  for (const spec of specs) {
    const name = spec.split(':').at(-1)!.replace(/^(refs\/)?heads\//, '');
    if (spec === ':' || name.includes('*')) out.many = true;
    else if (only || spec.startsWith(':')) out.deletes.push(name);
    else if (name !== '' && name !== 'HEAD') out.writes.push(name);
  }
  return out;
}

const ENDS = ['--abort', '--continue', '--quit', '--skip', '--edit-todo', '--show-current-patch'];

/** The command adds commits to the checked-out branch or rewrites it. Going on with one, or giving it up, was allowed when it began. */
export function commits(args: string[]): boolean {
  return ['commit', 'merge', 'cherry-pick', 'revert', 'am', 'rebase'].includes(args[1] ?? '') && !args.some((a) => ENDS.includes(a));
}
