import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { COPY_ENTRIES, ensureHostCopy, hostCopiesDir, isPackaged, localDataDir, PACKAGED_MARKER, pruneHostCopies, rootVersion } from '../src/host/copy.ts';
import { tmpDir } from './fixtures/tmp.ts';

/** A fake installed app: every copy entry, the packaged marker, and an extra file that is not copied. */
function installed(version = '1.2.3'): string {
  const root = tmpDir('strand-croot-');
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'strand', version }));
  for (const e of COPY_ENTRIES) {
    if (e === 'package.json') continue;
    mkdirSync(path.join(root, e), { recursive: true });
    writeFileSync(path.join(root, e, 'file.txt'), e);
  }
  mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules', '.bin', 'tool'), 'bin');
  writeFileSync(path.join(root, PACKAGED_MARKER), '');
  mkdirSync(path.join(root, 'dist', 'ui'), { recursive: true });
  writeFileSync(path.join(root, 'dist', 'ui', 'index.html'), 'ui');
  return root;
}

test('localDataDir is LOCALAPPDATA, XDG_DATA_HOME or ~/.local/share, and Application Support on macOS', () => {
  assert.equal(localDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Local');
  assert.equal(localDataDir('win32', {}, 'C:\\Users\\a'), path.win32.join('C:\\Users\\a', 'AppData', 'Local'));
  assert.equal(localDataDir('linux', { XDG_DATA_HOME: '/x/data' }, '/home/a'), '/x/data');
  assert.equal(localDataDir('linux', { XDG_DATA_HOME: 'relative' }, '/home/a'), '/home/a/.local/share');
  assert.equal(localDataDir('linux', {}, '/home/a'), '/home/a/.local/share');
  assert.equal(localDataDir('darwin', {}, '/Users/a'), '/Users/a/Library/Application Support');
  assert.equal(hostCopiesDir('linux', { XDG_DATA_HOME: '/x/data' }, '/home/a'), '/x/data/strand/host');
});

test('isPackaged needs the marker; rootVersion reads a plain version and refuses anything else', () => {
  const root = installed('2.0.0-beta.1');
  assert.equal(isPackaged(root), true);
  assert.equal(rootVersion(root), '2.0.0-beta.1');
  assert.equal(isPackaged(tmpDir('strand-cnot-')), false);
  for (const bad of ['../x', '1.2', '', 'a b']) {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: bad }));
    assert.throws(() => rootVersion(root), /version/);
  }
});

test('ensureHostCopy copies every entry, leaves the marker, the UI and .bin out, and writes complete last', async () => {
  const root = installed();
  const base = path.join(tmpDir('strand-cdata-'), 'strand', 'host');
  const dir = await ensureHostCopy({ root, base, version: '1.2.3' });
  assert.equal(dir, path.join(base, '1.2.3'));
  for (const e of COPY_ENTRIES) assert.ok(existsSync(path.join(dir, e)), e);
  assert.equal(readFileSync(path.join(dir, 'vendor', 'node', 'file.txt'), 'utf8'), 'vendor/node');
  assert.ok(existsSync(path.join(dir, 'complete')));
  assert.ok(!existsSync(path.join(dir, PACKAGED_MARKER)));
  assert.ok(!existsSync(path.join(dir, 'dist')));
  assert.ok(!existsSync(path.join(dir, 'node_modules', '.bin')));
  assert.deepEqual(readdirSync(base), ['1.2.3']);
});

test('a complete copy is used as it is, without copying', async () => {
  const root = installed();
  const base = tmpDir('strand-cdata-');
  const dir = await ensureHostCopy({ root, base, version: '1.2.3' });
  writeFileSync(path.join(dir, 'src', 'file.txt'), 'kept');
  let copied = 0;
  assert.equal(await ensureHostCopy({ root, base, version: '1.2.3', onCopy: () => copied++ }), dir);
  assert.equal(copied, 0);
  assert.equal(readFileSync(path.join(dir, 'src', 'file.txt'), 'utf8'), 'kept');
});

test('a copy without its complete marker is deleted and copied again', async () => {
  const root = installed();
  const base = tmpDir('strand-cdata-');
  const dir = path.join(base, '1.2.3');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'file.txt'), 'half');
  writeFileSync(path.join(dir, 'stray'), 'x');
  let copied = 0;
  await ensureHostCopy({ root, base, version: '1.2.3', onCopy: () => copied++ });
  assert.equal(copied, 1);
  assert.equal(readFileSync(path.join(dir, 'src', 'file.txt'), 'utf8'), 'src');
  assert.ok(!existsSync(path.join(dir, 'stray')));
  assert.ok(existsSync(path.join(dir, 'complete')));
});

test('ensureHostCopy leaves the event loop free while it copies', async () => {
  const root = installed();
  const base = tmpDir('strand-cdata-');
  let turned = false;
  setImmediate(() => (turned = true));
  await ensureHostCopy({ root, base, version: '1.2.3' });
  assert.ok(turned, 'a copy of hundreds of MB must not block the cockpit server');
});

test('ensureHostCopy refuses an app that lacks an entry, and leaves no folder behind', async () => {
  const base = tmpDir('strand-cdata-');
  const lacking = tmpDir('strand-clack-');
  writeFileSync(path.join(lacking, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  await assert.rejects(ensureHostCopy({ root: lacking, base, version: '1.2.3' }), /src/);
  assert.deepEqual(readdirSync(base), []);
});

test('pruneHostCopies deletes other versions and dead copies in progress, and keeps the kept ones', () => {
  const base = tmpDir('strand-cdata-');
  for (const v of ['1.0.0', '1.1.0', '1.2.0']) mkdirSync(path.join(base, v));
  mkdirSync(path.join(base, `.1.3.0.${process.pid}.aaaaaaaa.tmp`));
  mkdirSync(path.join(base, '.1.3.0.999999.bbbbbbbb.tmp'));
  writeFileSync(path.join(base, 'not-a-folder'), '');
  const deleted = pruneHostCopies({ base, keep: ['1.2.0', '1.0.0'], pidAlive: (pid) => pid === process.pid, log: () => {} });
  assert.deepEqual(deleted.sort(), ['.1.3.0.999999.bbbbbbbb.tmp', '1.1.0']);
  assert.deepEqual(readdirSync(base).sort(), [`.1.3.0.${process.pid}.aaaaaaaa.tmp`, '1.0.0', '1.2.0', 'not-a-folder']);
});

test('pruneHostCopies logs a copy it cannot delete and carries on; a missing base is no copies', () => {
  const base = tmpDir('strand-cdata-');
  for (const v of ['1.0.0', '1.1.0']) mkdirSync(path.join(base, v));
  const logged: string[] = [];
  const deleted = pruneHostCopies({
    base,
    keep: [],
    log: (m) => logged.push(m),
    remove: (p) => {
      if (p.endsWith('1.0.0')) throw new Error('EBUSY');
    },
  });
  assert.deepEqual(deleted, ['1.1.0']);
  assert.match(logged.join('\n'), /1\.0\.0.*EBUSY/);
  assert.deepEqual(pruneHostCopies({ base: path.join(base, 'none'), keep: [], log: () => {} }), []);
});
