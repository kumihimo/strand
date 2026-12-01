// The one way a test makes a temp folder: it is removed when the test file's process exits.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made: string[] = [];

/**
 * Remove every folder tmpDir made. node --test runs each file in its own process, so 'exit' fires once per
 * file, after its servers and children are closed. A folder that cannot go (a handle still open on Windows)
 * is left behind rather than failing the run.
 */
function cleanUp(): void {
  for (const dir of made.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Left for the OS temp cleaner.
    }
  }
}
process.on('exit', cleanUp);

/** A new empty folder in the OS temp folder, named `<prefix>XXXXXX`, removed when this process exits. */
export function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
