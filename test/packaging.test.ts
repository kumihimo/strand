import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const build = pkg.build;

function targets(t: unknown): { target: string; arch: string[] }[] {
  const list = Array.isArray(t) ? t : [t];
  return list.map((x) => (typeof x === 'string' ? { target: x, arch: [] } : x));
}

test('Windows builds a per-user NSIS installer for x64 that shows the install folder', () => {
  assert.deepEqual(targets(build.win.target), [{ target: 'nsis', arch: ['x64'] }]);
  assert.equal(build.nsis.oneClick, false);
  assert.equal(build.nsis.perMachine, false);
  assert.equal(build.nsis.allowToChangeInstallationDirectory, true);
  assert.equal(build.nsis.artifactName, '${productName}-Setup-${version}.${ext}');
});

test('Linux builds a .deb and an AppImage for x64, with a maintainer for the .deb', () => {
  assert.deepEqual(targets(build.linux.target), [
    { target: 'deb', arch: ['x64'] },
    { target: 'AppImage', arch: ['x64'] },
  ]);
  assert.match(build.linux.maintainer, /^The Strand Authors <[^>]+>$/);
  assert.equal(build.appImage.artifactName, '${productName}-${version}.${ext}');
});

test('the packaging config names the GitHub release feed for the updater, but no build publishes', () => {
  assert.deepEqual(build.publish, { provider: 'github', owner: 'kumihimo', repo: 'strand' });
  for (const name of ['dist:win:unpacked', 'dist:win:installer', 'dist:linux']) {
    assert.match(pkg.scripts[name], /--publish never/, `${name} passes --publish never`);
  }
});

test('the release key is packaged into the app, for the updater to verify SHA256SUMS.asc', () => {
  assert.ok(build.files.includes('RELEASE-KEY.asc'));
});

// A Windows checkout may turn LF into CRLF; the job splitter below works on LF.
const workflow = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');
const job = (name: string) => {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `job ${name}`);
  const next = workflow.slice(start + 1).search(/\n  [a-z]+:\n/);
  return next < 0 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
};

test('AT-1 the release workflow carries the update feed files from the builds to the draft release', () => {
  const linux = job('linux');
  assert.match(linux, /release\/latest-linux\.yml/);
  const windows = job('windows');
  assert.match(windows, /release\/latest\.yml/);
  assert.match(windows, /release\/Strand-Setup-\$\{\{ env\.VERSION \}\}\.exe\.blockmap/);
  for (const name of ['checksums', 'publish']) {
    const j = job(name);
    for (const f of [/latest\.yml/, /latest-linux\.yml/, /\.exe\.blockmap/]) assert.match(j, f, `${name} carries ${f}`);
  }
});

test('the dist scripts build the unpacked tree, then the installer over it, and the Linux packages', () => {
  assert.match(pkg.scripts['dist:win:unpacked'], /electron-builder --win --x64 --dir\b/);
  assert.match(pkg.scripts['dist:win:installer'], /electron-builder --win nsis --x64 --prepackaged release[/\\]win-unpacked\b/);
  assert.match(pkg.scripts['dist:linux'], /electron-builder --linux deb AppImage --x64\b/);
  assert.match(pkg.scripts.package, /electron-builder --dir\b/, 'npm run package stays the dev build');
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

test('no code or build option turns off the Chromium sandbox', () => {
  const flag = 'no-' + 'sandbox';
  assert.ok(!JSON.stringify(build).includes(flag), 'build options');
  assert.ok(!JSON.stringify(pkg.scripts).includes(flag), 'scripts');
  for (const f of [...walk(join(root, 'electron')), ...walk(join(root, 'src'))]) {
    assert.ok(!readFileSync(f, 'utf8').includes(flag), f);
  }
});

test('AT-3 every build fetches the pinned tools first, for the platform it builds', () => {
  assert.match(pkg.scripts.package, /node scripts\/fetch-vendor\.ts && electron-builder --dir\b/);
  assert.match(pkg.scripts['dist:win:unpacked'], /^node scripts\/fetch-vendor\.ts win-x64 && electron-builder --win/);
  assert.match(pkg.scripts['dist:linux'], /^node scripts\/fetch-vendor\.ts linux-x64 && electron-builder --linux/);
  assert.doesNotMatch(pkg.scripts['dist:win:installer'], /fetch-vendor/, 'the installer wraps the tree already built');
});

test('AT-3 the app carries the plugin, the tools and the notices, and afterPack points its hooks at the bundled Node', () => {
  for (const f of ['vendor/**/*', 'hooks/**/*', 'commands/**/*', 'skills/**/*', '.claude-plugin/**/*', 'LICENSE', 'NOTICE']) {
    assert.ok(build.files.includes(f), f);
  }
  assert.equal(build.afterPack, 'scripts/after-pack.ts');
});

test('R4 the installer carries the Visual C++ Redistributable; the app folder does not', () => {
  assert.equal(build.nsis.include, 'installer/vcredist.nsh');
  assert.ok(build.files.includes('!vendor/vcredist/**'), 'the redistributable stays out of the app');
  assert.ok(build.files.indexOf('!vendor/vcredist/**') > build.files.indexOf('vendor/**/*'), 'the exclusion comes after vendor/**/*');
});

test('R4 the installer runs the redistributable quietly only when vcruntime140.dll is missing, and never aborts on it', () => {
  const nsh = readFileSync(join(root, 'installer', 'vcredist.nsh'), 'utf8').replace(/\r\n/g, '\n');
  const code = nsh.split('\n').filter((l) => !/^\s*;/.test(l)).join('\n');
  const manifest = JSON.parse(readFileSync(join(root, 'vendor', 'manifest.json'), 'utf8'));
  const file = manifest.tools.vcredist.platforms['win-x64'].file;
  assert.match(code, /!macro customInstall\b[\s\S]*!macroend/);
  assert.ok(code.includes(`"\${PROJECT_DIR}\\vendor\\vcredist\\${file}"`), 'packs the file fetch-vendor saved');
  // The 32-bit installer sees SysWOW64 as System32 unless redirection is off; the x64 DLL is in the real one.
  const off = code.indexOf('${DisableX64FSRedirection}');
  const check = code.search(/\$\{IfNot\} \$\{FileExists\} "\$WINDIR\\System32\\vcruntime140\.dll"/);
  const on = code.indexOf('${EnableX64FSRedirection}');
  assert.ok(off >= 0 && check > off && on > check, 'checks the 64-bit System32 with redirection off, then turns it back on');
  const exec = code.search(/ExecWait '"\$PLUGINSDIR\\vc_redist\.x64\.exe" \/install \/quiet \/norestart' \$0/);
  assert.ok(exec > check, 'runs inside the check');
  assert.doesNotMatch(code, /\b(Abort|Quit|SetErrorLevel)\b/, 'a failed or declined run leaves the Strand install going');
});

// The hicolor icon theme lists these sizes and nothing above 512. An icon installed under any other
// size folder (the 1024x1024 one electron-builder makes from a single PNG) is never found by the desktop.
const HICOLOR_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];

test('Linux packages the icon at the sizes the hicolor theme lists', () => {
  const dir = join(root, build.linux.icon);
  assert.ok(statSync(dir).isDirectory(), 'linux.icon is a folder of sized PNGs');
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, HICOLOR_SIZES.map((s) => `${s}x${s}.png`).sort());
  for (const size of HICOLOR_SIZES) {
    const png = readFileSync(join(dir, `${size}x${size}.png`));
    assert.equal(png.toString('latin1', 1, 4), 'PNG');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size], `${size}x${size}.png is that size`);
  }
});

test('electron-builder starts with the versions that overrides in package.json give it', async () => {
  // By a variable, since its own types do not pass our typecheck.
  const name: string = 'electron-builder';
  assert.equal(typeof (await import(name)).build, 'function');
});
