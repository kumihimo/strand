import { readFileSync, rmSync } from 'node:fs';
import { writePrivateAtomic } from './atomic.ts';

/**
 * What a client needs to reach the session host, as written to `host.json`: the wire protocol
 * version, the host's own version and pid, the per-launch key (64 hex), the host id (32 hex) and
 * when it started.
 */
export type HostInfo = { protocol: 1; version: string; pid: number; key: string; id: string; startedAt: string };

const KEY = /^[0-9a-f]{64}$/;
const ID = /^[0-9a-f]{32}$/;

function valid(v: unknown): v is HostInfo {
  if (v === null || typeof v !== 'object') return false;
  const { protocol, version, pid, key, id, startedAt } = v as Record<string, unknown>;
  return (
    protocol === 1 &&
    typeof version === 'string' && version !== '' &&
    Number.isInteger(pid) && (pid as number) > 0 &&
    typeof key === 'string' && KEY.test(key) &&
    typeof id === 'string' && ID.test(id) &&
    typeof startedAt === 'string'
  );
}

/** Write the file atomically and user-only (see `writePrivateAtomic`). */
export function writeHostFile(file: string, i: HostInfo): void {
  if (!valid(i)) throw new Error('writeHostFile: invalid host info');
  const { protocol, version, pid, key, id, startedAt } = i;
  writePrivateAtomic(file, JSON.stringify({ protocol, version, pid, key, id, startedAt }) + '\n');
}

/** The host info in the file, or undefined when it is missing, unreadable or invalid. */
export function readHostFile(file: string): HostInfo | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!valid(v)) return undefined;
    return { protocol: 1, version: v.version, pid: v.pid, key: v.key, id: v.id, startedAt: v.startedAt };
  } catch {
    return undefined;
  }
}

/** Remove the file, but only while it still names `pid`: a stopping host must not delete a newer host's file. */
export function removeHostFile(file: string, pid: number): void {
  try {
    if (readHostFile(file)?.pid === pid) rmSync(file, { force: true });
  } catch {
    // Called on exit: never throw.
  }
}
