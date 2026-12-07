// The command lines of every process of this machine, for tests that check nothing was left running.
import { readdirSync, readFileSync } from 'node:fs';
import { baseEnv, runWith } from './env.ts';

/**
 * Every running process as `<pid> <command line>`: /proc on linux, `ps` on darwin, CIM on win32. A process that
 * ends while it is read is left out.
 */
export async function commandLines(): Promise<string[]> {
  if (process.platform === 'linux') {
    const out: string[] = [];
    for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((x) => x !== '').join(' ');
        if (cmd !== '') out.push(`${pid} ${cmd}`);
      } catch {
        // Gone meanwhile.
      }
    }
    return out;
  }
  if (process.platform === 'darwin') {
    const r = await runWith('ps', ['-axo', 'pid=,args='], { env: baseEnv() });
    return r.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  }
  const r = await runWith(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CommandLine }"],
    { env: baseEnv() },
  );
  return r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
}

/** The processes whose command line contains any of `needles`, leaving out this test process and the listing itself. */
export async function processesNaming(needles: string[]): Promise<string[]> {
  const own = String(process.pid);
  return (await commandLines()).filter((l) => !l.startsWith(`${own} `) && !l.includes('Get-CimInstance') && needles.some((n) => l.includes(n)));
}
