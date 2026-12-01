import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The strand version from this checkout's package.json, `0.0.0` when it cannot be read. */
export function strandVersion(): string {
  try {
    const v: unknown = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')).version;
    return typeof v === 'string' && v !== '' ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
