// A stand-in for `claude -p` as a review starts it. It writes down how it was called (arguments, environment, folder with
// its files, stdin) and answers from `plan.json`. An agent is known by the task in its prompt, a check by the finding.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Specialist } from '../../src/core/review.ts';

/** What one agent does: gives this structured answer, or one of the other things. `hold`: only once this file is there. */
export type Act = { answer?: unknown; raw?: string; exit?: number; stderr?: string; error?: string; huge?: true; sleepMs?: number; hold?: string; children?: true };
/** `checks`: by the title of the finding. One that is not named holds. */
export type Plan = Partial<Record<Specialist, Act>> & { checks?: Record<string, Act>; lacks?: string };
export type Call = { who: string; args: string[]; env: Record<string, string>; cwd: string; files: string[]; stdin: string; pid: number };

const TASKS: [Specialist, string][] = [['bugs', 'Look for bugs'], ['security', 'Look for security'], ['criteria', "has the bead's criteria"], ['tests', 'Look at the tests'], ['rules', "has the repo's own rules"]];

/** Make a `claude` that follows `plan`, in the new folder `dir`. */
export function reviewClaude(dir: string, plan: Plan) {
  const calls = join(dir, 'calls');
  mkdirSync(calls, { recursive: true });
  const setPlan = (p: Plan) => writeFileSync(join(dir, 'plan.json'), JSON.stringify(p));
  setPlan(plan);
  const self = fileURLToPath(import.meta.url);
  const win = process.platform === 'win32';
  const path = join(dir, win ? 'claude.cmd' : 'claude');
  writeFileSync(path, win ? `@"${process.execPath}" "${self}" "${dir}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${self}" "${dir}" "$@"\n`);
  chmodSync(path, 0o755);
  return {
    path,
    setPlan,
    calls: (): Call[] => readdirSync(calls).sort().map((f) => JSON.parse(readFileSync(join(calls, f), 'utf8')) as Call),
  };
}

const HELP = ['--restricted', '--safe-mode', '--tools <tools...>', '--strict-mcp-config', '--disallowedTools, --disallowed-tools <tools...>', '--disable-slash-commands', '--no-chrome', '--no-session-persistence', '--permission-mode <mode>', '--permission-prompts <target>', '--output-format <format>', '--json-schema <schema>', '--max-budget-usd <amount>', '--session-id <uuid>', '--system-prompt <prompt>'];

async function main(dir: string, args: string[]): Promise<void> {
  const plan = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')) as Plan;
  if (args[0] === '--help') {
    process.stdout.write(HELP.filter((h) => h.split(/[ ,]/)[0] !== plan.lacks).map((h) => `  ${h}  Text\n`).join(''));
    return;
  }
  let stdin = '';
  for await (const c of process.stdin.setEncoding('utf8')) stdin += c;
  const title = /^title: (.*)$/m.exec(stdin)?.[1];
  const task = TASKS.find(([, words]) => stdin.slice(0, 1500).includes(words))?.[0];
  const who = stdin.startsWith('Another agent reviewed') ? `check: ${title}` : (task ?? 'nobody');
  const act: Act = who.startsWith('check: ') ? (plan.checks?.[title!] ?? { answer: { verdict: 'holds', reason: 'The code shows it.' } }) : (plan[task!] ?? { answer: { findings: [] } });
  const files = readdirSync('.', { recursive: true, encoding: 'utf8' }).map((f) => f.replaceAll('\\', '/')).sort();
  const call: Call = { who, args, env: process.env as Record<string, string>, cwd: process.cwd(), files, stdin, pid: process.pid };
  // Renamed into place: a review that fails ends its agents, and one can be in the middle of this.
  const file = `${String(Date.now())}-${process.pid}.json`;
  writeFileSync(join(dir, file), JSON.stringify(call));
  renameSync(join(dir, file), join(dir, 'calls', file));
  if (act.children) {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(join(dir, 'child.pid'), String(child.pid));
  }
  while (act.hold && !existsSync(act.hold)) await new Promise((r) => setTimeout(r, 50));
  if (act.sleepMs) await new Promise((r) => setTimeout(r, act.sleepMs));
  if (act.stderr) process.stderr.write(act.stderr);
  if (act.huge) process.stdout.write('x'.repeat(3_000_000));
  else if (act.raw !== undefined) process.stdout.write(act.raw);
  else if (act.error !== undefined) process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: act.error, total_cost_usd: 0.25 }));
  else if (act.exit === undefined) process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: act.answer, total_cost_usd: 0.25 }));
  process.exitCode = act.exit ?? 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv[2]!, process.argv.slice(3));
