import { appendFileSync, renameSync, statSync } from 'node:fs';

/** The log is rotated once it reaches this size. */
export const MAX_LOG_BYTES = 1024 * 1024;

/**
 * A log function that appends `<iso time> <message>` lines to `file`, user-only. Once the file
 * reaches `maxBytes` it is renamed to `<file>.1`, replacing the old copy, and a new file starts.
 * A line break in a message becomes a space. It never throws: a line that cannot be written is
 * dropped. Callers never pass session input, output or a secret.
 */
export function createLog(file: string, o: { maxBytes?: number } = {}): (message: string) => void {
  const max = o.maxBytes ?? MAX_LOG_BYTES;
  return (message) => {
    try {
      try {
        if (statSync(file).size >= max) renameSync(file, `${file}.1`);
      } catch {
        // No file yet, or it cannot be rotated: append anyway.
      }
      appendFileSync(file, `${new Date().toISOString()} ${String(message).replace(/[\r\n]+/g, ' ')}\n`, { mode: 0o600 });
    } catch {
      // The log is best effort.
    }
  };
}
