import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from '../core/binding.ts';

/**
 * Write `text` to `file` atomically: a temp file in the same folder (mode 0o600 on POSIX), then a
 * rename over the old one. Windows relies on the ACL of the folder under %APPDATA%.
 */
export function writePrivateAtomic(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  // A temp file left by a crash may carry other permissions: start from nothing.
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  renameWithRetry(tmp, file);
}
