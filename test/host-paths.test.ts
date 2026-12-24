import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, hostDir, hostFile, hostHash, journalFile, lockFile, logFile, pipePath, runDir } from '../src/host/paths.ts';
import { readHostFile, removeHostFile, writeHostFile, type HostInfo } from '../src/host/hostfile.ts';
import { tmpDir } from './fixtures/tmp.ts';

const posix = process.platform !== 'win32';

test('hostHash is 16 hex, stable, and differs per dir and user', () => {
  const a = hostHash('ann', '/home/ann/.config/strand', 'linux');
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(a, hostHash('ann', '/home/ann/.config/strand', 'linux'));
  assert.notEqual(a, hostHash('ann', '/home/ann/.config/other', 'linux'));
  assert.notEqual(a, hostHash('bob', '/home/ann/.config/strand', 'linux'));
});

test('hostHash folds case on win32 only', () => {
  assert.equal(hostHash('ann', 'C:\\Users\\Ann\\strand', 'win32'), hostHash('ann', 'c:\\users\\ann\\STRAND', 'win32'));
  assert.notEqual(hostHash('ann', '/a/Strand', 'linux'), hostHash('ann', '/a/strand', 'linux'));
});

test('hostDir is the config dir, or its dev folder for a dev cockpit, so the two hosts never meet', () => {
  assert.equal(hostDir('/c', {}), '/c');
  assert.equal(hostDir('/c', { STRAND_DEV: '1' }), join('/c', 'dev'));
  const pipe = (env: NodeJS.ProcessEnv) => pipePath({ platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1' }, configDir: hostDir('/c', env), user: 'ann' });
  assert.notEqual(pipe({}), pipe({ STRAND_DEV: '1' }));
  assert.notEqual(hostFile(hostDir('/c', {})), hostFile(hostDir('/c', { STRAND_DEV: '1' })));
});

test('file names sit under the config dir', () => {
  assert.equal(runDir('/c'), join('/c', 'run'));
  assert.equal(lockFile('/c'), join('/c', 'run', 'host.lock'));
  assert.equal(journalFile('/c'), join('/c', 'run', 'host-sessions.json'));
  assert.equal(logFile('/c'), join('/c', 'run', 'host.log'));
  assert.equal(hostFile('/c'), join('/c', 'host.json'));
});

test('pipePath per platform', () => {
  const h = hostHash('ann', '/c', 'linux');
  assert.equal(pipePath({ platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1' }, configDir: '/c', user: 'ann' }), `/run/user/1/strand/host-${h}.sock`);
  assert.equal(pipePath({ platform: 'linux', env: {}, configDir: '/c', user: 'ann' }), `/c/run/host-${h}.sock`);
  const hd = hostHash('ann', '/c', 'darwin');
  assert.equal(pipePath({ platform: 'darwin', env: { TMPDIR: '/var/folders/x/T' }, configDir: '/c', user: 'ann' }), `/var/folders/x/T/strand/host-${hd}.sock`);
  assert.equal(pipePath({ platform: 'darwin', env: {}, configDir: '/c', user: 'ann' }), `/c/run/host-${hd}.sock`);
  const hw = hostHash('ann', 'C:\\c', 'win32');
  assert.equal(pipePath({ platform: 'win32', env: {}, configDir: 'C:\\c', user: 'ann' }), `\\\\.\\pipe\\strand-host-${hw}`);
});

test('a socket path over 100 bytes falls back to the run folder, else throws', () => {
  const long = '/' + 'x'.repeat(90);
  const p = pipePath({ platform: 'linux', env: { XDG_RUNTIME_DIR: long }, configDir: '/c', user: 'ann' });
  assert.ok(p.startsWith('/c/run/'));
  assert.throws(
    () => pipePath({ platform: 'linux', env: { XDG_RUNTIME_DIR: long }, configDir: '/' + 'y'.repeat(95), user: 'ann' }),
    /socket path.*too long/i,
  );
});

test('ensurePrivateDir makes 0700 and refuses a group-readable folder', { skip: !posix }, () => {
  const root = tmpDir('strand-host-paths-');
  const d = join(root, 'a', 'run');
  ensurePrivateDir(d);
  assert.equal(statSync(d).mode & 0o777, 0o700);
  ensurePrivateDir(d);
  const open = join(root, 'open');
  mkdirSync(open, { mode: 0o755 });
  assert.throws(() => ensurePrivateDir(open), /private|permission|mode/i);
});

test('ensurePrivateDir refuses a symlink, a file and a folder another user owns', { skip: !posix }, () => {
  const root = tmpDir('strand-host-paths-');
  const real = join(root, 'real');
  mkdirSync(real, { mode: 0o700 });
  const link = join(root, 'link');
  symlinkSync(real, link);
  assert.throws(() => ensurePrivateDir(link), /symbolic link/i);
  const file = join(root, 'file');
  writeFileSync(file, '');
  assert.throws(() => ensurePrivateDir(file));
  assert.throws(() => ensurePrivateDir(real, { uid: process.getuid!() + 1 }), /belongs to another user/);
  ensurePrivateDir(real, { uid: process.getuid!() });
});

const info: HostInfo = { protocol: 1, version: '1.2.3', pid: 4242, key: 'a'.repeat(64), id: 'b'.repeat(32), startedAt: '2026-12-01T00:00:00.000Z' };

test('host.json round trips, mode 0600, no temp left', () => {
  const dir = tmpDir('strand-host-file-');
  const file = join(dir, 'host.json');
  writeHostFile(file, info);
  assert.deepEqual(readHostFile(file), info);
  if (posix) assert.equal(statSync(file).mode & 0o777, 0o600);
  writeHostFile(file, { ...info, pid: 5 });
  assert.equal(readHostFile(file)?.pid, 5);
  assert.deepEqual(readdirSync(dir), ['host.json']);
});

test('readHostFile is undefined for missing, malformed or invalid content', () => {
  const dir = tmpDir('strand-host-file-');
  const file = join(dir, 'host.json');
  assert.equal(readHostFile(file), undefined);
  writeFileSync(file, '{nope');
  assert.equal(readHostFile(file), undefined);
  for (const bad of [
    { ...info, protocol: 2 }, { ...info, key: 'A'.repeat(64) }, { ...info, key: 'a'.repeat(63) },
    { ...info, id: 'b'.repeat(31) }, { ...info, pid: 0 }, { ...info, pid: 1.5 }, { ...info, version: '' },
    { ...info, startedAt: 3 },
  ]) {
    writeFileSync(file, JSON.stringify(bad));
    assert.equal(readHostFile(file), undefined, JSON.stringify(bad));
  }
  assert.throws(() => writeHostFile(file, { ...info, protocol: 2 as 1 }));
});

test('removeHostFile removes only while the file names the pid', () => {
  const dir = tmpDir('strand-host-file-');
  const file = join(dir, 'host.json');
  writeHostFile(file, info);
  removeHostFile(file, 1);
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, 'utf8').includes('"pid":4242'), true);
  removeHostFile(file, 4242);
  assert.equal(existsSync(file), false);
  removeHostFile(file, 4242);
});
