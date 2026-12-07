// Kill what a test's session host left running: the hosts and their sessions.
import { readFileSync } from 'node:fs';
import { readHostFile } from '../../src/host/hostfile.ts';
import { readJournal } from '../../src/host/journal.ts';
import { hostFile, journalFile, logFile } from '../../src/host/paths.ts';

const posix = process.platform !== 'win32';

function kill(pid: number, group: boolean): void {
  try {
    process.kill(group && posix ? -pid : pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/**
 * Kill every host and session the host folder `dir` knows of, plus `extra` pids. Hosts come from the log and
 * host.json; sessions from the journal, and from the log for the ones a starting host's sweep dropped from the
 * journal on win32 without killing them ("process N survived its host"). On linux and darwin a session's whole
 * process group is killed.
 */
export function killHosts(dir: string, extra: Iterable<number> = []): void {
  let log = '';
  try {
    log = readFileSync(logFile(dir), 'utf8');
  } catch {
    // No host was started.
  }
  const info = readHostFile(hostFile(dir));
  const hosts = [...log.matchAll(/started host \w+, pid (\d+)/g)].map((m) => Number(m[1]));
  for (const pid of [...hosts, ...(info ? [info.pid] : []), ...extra]) kill(pid, false);
  for (const e of readJournal(journalFile(dir))) kill(e.pgid ?? e.pid, true);
  for (const m of log.matchAll(/process (\d+) survived its host/g)) kill(Number(m[1]), false);
}
