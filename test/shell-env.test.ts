import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveShellPath } from '../electron/shell-env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const posix = process.platform !== 'win32';

/** A stub login shell: a sh script that ignores its flags and runs `body`, with `-c`'s command in "$4". */
function stubShell(body: string): string {
  const dir = tmpDir('strand-shell-');
  const file = path.join(dir, 'stub-shell');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const quiet = { log: () => {} };

test('resolveShellPath returns the PATH the interactive login shell sets, around rc noise', { skip: !posix }, async () => {
  const shell = stubShell('echo "welcome banner"; PATH="/extra/bin:$PATH"; export PATH; eval "$4"; echo trailing');
  const got = await resolveShellPath({ platform: 'linux', env: { SHELL: shell, PATH: '/usr/bin:/bin' }, timeoutMs: 5000, ...quiet });
  assert.equal(got, '/extra/bin:/usr/bin:/bin');
});

test('resolveShellPath passes -i -l -c to the shell', { skip: !posix }, async () => {
  const shell = stubShell('[ "$1 $2 $3" = "-i -l -c" ] || exit 3; eval "$4"');
  const got = await resolveShellPath({ platform: 'linux', env: { SHELL: shell, PATH: '/usr/bin:/bin' }, timeoutMs: 5000, ...quiet });
  assert.equal(got, '/usr/bin:/bin');
});

test('a shell that hangs gives undefined within the timeout, so the inherited PATH stays', { skip: !posix }, async () => {
  const shell = stubShell('exec sleep 30');
  const lines: string[] = [];
  const start = Date.now();
  const got = await resolveShellPath({ platform: 'linux', env: { SHELL: shell, PATH: '/usr/bin:/bin' }, timeoutMs: 300, log: (l) => lines.push(l) });
  assert.equal(got, undefined);
  assert.ok(Date.now() - start < 3000, 'resolved soon after the timeout');
  assert.match(lines.join('\n'), /did not answer/);
});

test('a shell that exits 1 gives undefined', { skip: !posix }, async () => {
  const shell = stubShell('eval "$4"; exit 1');
  const lines: string[] = [];
  const got = await resolveShellPath({ platform: 'linux', env: { SHELL: shell, PATH: '/usr/bin:/bin' }, timeoutMs: 5000, log: (l) => lines.push(l) });
  assert.equal(got, undefined);
  assert.match(lines.join('\n'), /exited with 1/);
});

test('a shell that cannot be started gives undefined', async () => {
  const got = await resolveShellPath({ platform: 'linux', env: { SHELL: path.join(tmpdir(), 'no-such-shell-xyz'), PATH: '/usr/bin' }, timeoutMs: 5000, ...quiet });
  assert.equal(got, undefined);
});

test('output without the markers, or an empty PATH, gives undefined', { skip: !posix }, async () => {
  for (const body of ['echo PATH=/x/bin', 'PATH= eval "$4"']) {
    const got = await resolveShellPath({ platform: 'linux', env: { SHELL: stubShell(body), PATH: '/usr/bin' }, timeoutMs: 5000, ...quiet });
    assert.equal(got, undefined, body);
  }
});

test('Windows keeps its inherited environment: no shell runs', async () => {
  const shell = stubShell('touch "$0.ran"; eval "$4"');
  const got = await resolveShellPath({ platform: 'win32', env: { SHELL: shell, PATH: 'C:\\Windows' }, timeoutMs: 5000, ...quiet });
  assert.equal(got, undefined);
  assert.equal(existsSync(`${shell}.ran`), false, 'the shell never ran');
});

test('STRAND_NO_SHELL_ENV skips the shell', { skip: !posix }, async () => {
  const shell = stubShell('PATH="/extra/bin:$PATH"; export PATH; eval "$4"');
  const got = await resolveShellPath({ platform: 'linux', env: { SHELL: shell, PATH: '/usr/bin', STRAND_NO_SHELL_ENV: '1' }, timeoutMs: 5000, ...quiet });
  assert.equal(got, undefined);
});
