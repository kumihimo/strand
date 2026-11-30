import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fetchVendor, main, parseManifest, type Manifest } from '../scripts/fetch-vendor.ts';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
/** A fake archive: JSON of path -> content, unpacked by `extract` below. */
const archive = (files: Record<string, string>) => new TextEncoder().encode(JSON.stringify(files));
const extract = async (file: string, dest: string) => {
  const files = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dest, p)), { recursive: true });
    writeFileSync(path.join(dest, p), c);
  }
};

const NODE = archive({ 'node-v1/bin/node': 'NODE', 'node-v1/LICENSE': 'MIT node', 'node-v1/README.md': 'x' });
const GIT = archive({ 'bin/git': 'GIT', 'libexec/git-core/git': 'GIT' });
const COPYING = new TextEncoder().encode('GPLv2');

function manifest(over: { nodeSha?: string; gitSha?: string; copyingSha?: string } = {}): Manifest {
  return parseManifest(
    JSON.stringify({
      tools: {
        node: {
          name: 'Node.js',
          version: '1',
          licence: 'MIT',
          platforms: {
            'linux-x64': { url: 'https://x.test/node.tar.xz', sha256: over.nodeSha ?? sha(NODE), files: { node: 'node-v1/bin/node', LICENSE: 'node-v1/LICENSE' } },
          },
        },
        git: {
          name: 'Git',
          version: '2',
          licence: 'GPL-2.0-only',
          extras: [{ url: 'https://x.test/COPYING', sha256: over.copyingSha ?? sha(COPYING), to: 'COPYING' }],
          platforms: { 'linux-x64': { url: 'https://x.test/git.tar.gz', sha256: over.gitSha ?? sha(GIT), tree: '.', check: ['bin/git', 'libexec/git-core/git'] } },
        },
      },
    }),
  );
}

const served: Record<string, Uint8Array> = { 'https://x.test/node.tar.xz': NODE, 'https://x.test/git.tar.gz': GIT, 'https://x.test/COPYING': COPYING };
const download = async (url: string) => {
  const b = served[url];
  if (!b) throw new Error(`HTTP 404 for ${url}`);
  return b;
};

function withVendor(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'strand-fetch-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const left = (dir: string) => readdirSync(dir).sort();

test(
  'AT-2 when every hash matches, each tool is unpacked into its folder',
  withVendor(async (dir) => {
    await fetchVendor({ manifest: manifest(), platform: 'linux-x64', vendorDir: dir, download, extract });
    assert.equal(readFileSync(path.join(dir, 'node', 'node'), 'utf8'), 'NODE');
    assert.equal(readFileSync(path.join(dir, 'node', 'LICENSE'), 'utf8'), 'MIT node');
    assert.equal(existsSync(path.join(dir, 'node', 'README.md')), false, 'only the listed files');
    assert.equal(readFileSync(path.join(dir, 'git', 'bin', 'git'), 'utf8'), 'GIT');
    assert.equal(readFileSync(path.join(dir, 'git', 'COPYING'), 'utf8'), 'GPLv2');
    assert.deepEqual(left(dir), ['git', 'node']);
  }),
);

test(
  'AT-2 a download whose SHA256 is not the pin fails, names the tool, and installs nothing',
  withVendor(async (dir) => {
    await assert.rejects(
      fetchVendor({ manifest: manifest({ gitSha: 'a'.repeat(64) }), platform: 'linux-x64', vendorDir: dir, download, extract }),
      /git: SHA256 mismatch for https:\/\/x\.test\/git\.tar\.gz/,
    );
    assert.deepEqual(left(dir), [], 'no tool, not even the ones that matched, and no temp folders');
  }),
);

test(
  'AT-2 an extra file (a licence) with the wrong SHA256 fails too',
  withVendor(async (dir) => {
    await assert.rejects(
      fetchVendor({ manifest: manifest({ copyingSha: 'b'.repeat(64) }), platform: 'linux-x64', vendorDir: dir, download, extract }),
      /git: SHA256 mismatch for https:\/\/x\.test\/COPYING/,
    );
    assert.deepEqual(left(dir), []);
  }),
);

test(
  'AT-2 a download that is missing fails and names the tool',
  withVendor(async (dir) => {
    const gone = async (url: string) => (url.endsWith('node.tar.xz') ? Promise.reject(new Error('HTTP 404')) : download(url));
    await assert.rejects(fetchVendor({ manifest: manifest(), platform: 'linux-x64', vendorDir: dir, download: gone, extract }), /node: download of https:\/\/x\.test\/node\.tar\.xz failed: HTTP 404/);
    assert.deepEqual(left(dir), []);
  }),
);

test(
  'AT-2 an archive without a file the manifest names fails and leaves no partial tool',
  withVendor(async (dir) => {
    const short = archive({ 'node-v1/bin/node': 'NODE' });
    served['https://x.test/short.tar.xz'] = short;
    const m = manifest();
    m.tools.node!.platforms['linux-x64'] = { url: 'https://x.test/short.tar.xz', sha256: sha(short), files: { node: 'node-v1/bin/node', LICENSE: 'node-v1/LICENSE' } };
    await assert.rejects(fetchVendor({ manifest: m, platform: 'linux-x64', vendorDir: dir, download, extract }), /node: missing file node-v1\/LICENSE/);
    assert.equal(existsSync(path.join(dir, 'node')), false);
    assert.ok(left(dir).every((n) => !n.startsWith('.')), 'no staging folder left');
  }),
);

test(
  'AT-2 a tool with no pin for the platform fails',
  withVendor(async (dir) => {
    await assert.rejects(fetchVendor({ manifest: manifest(), platform: 'win-x64', vendorDir: dir, download, extract }), /node: no pin for win-x64/);
  }),
);

test(
  'a tool already fetched for the same pin is not downloaded again; a changed pin replaces it',
  withVendor(async (dir) => {
    await fetchVendor({ manifest: manifest(), platform: 'linux-x64', vendorDir: dir, download, extract });
    const asked: string[] = [];
    const counting = async (url: string) => (asked.push(url), download(url));
    await fetchVendor({ manifest: manifest(), platform: 'linux-x64', vendorDir: dir, download: counting, extract });
    assert.deepEqual(asked, []);
    writeFileSync(path.join(dir, 'git', 'stale'), '');
    const newer = archive({ 'bin/git': 'GIT2', 'libexec/git-core/git': 'GIT2' });
    served['https://x.test/git.tar.gz'] = newer;
    try {
      await fetchVendor({ manifest: manifest({ gitSha: sha(newer) }), platform: 'linux-x64', vendorDir: dir, download: counting, extract });
    } finally {
      served['https://x.test/git.tar.gz'] = GIT;
    }
    assert.deepEqual(asked.sort(), ['https://x.test/COPYING', 'https://x.test/git.tar.gz']);
    assert.equal(readFileSync(path.join(dir, 'git', 'bin', 'git'), 'utf8'), 'GIT2');
    assert.equal(existsSync(path.join(dir, 'git', 'stale')), false, 'the old folder is replaced, not merged');
  }),
);

test('the manifest is refused when a pin is not a SHA256, a URL is not https, or a path leaves its folder', () => {
  const base = { name: 'N', version: '1', licence: 'MIT' };
  const one = (entry: object, tool: object = {}) =>
    JSON.stringify({ tools: { node: { ...base, ...tool, platforms: { 'linux-x64': { url: 'https://x.test/a', sha256: 'c'.repeat(64), files: { node: 'a' }, ...entry } } } } });
  assert.throws(() => parseManifest(one({ sha256: 'abc' })), /sha256/);
  assert.throws(() => parseManifest(one({ url: 'http://x.test/a' })), /https/);
  assert.throws(() => parseManifest(one({ files: { node: '../a' } })), /path/);
  assert.throws(() => parseManifest(one({ files: { '/etc/x': 'a' } })), /path/);
  assert.throws(() => parseManifest(one({ files: undefined })), /files, tree or file/);
  assert.throws(() => parseManifest(one({}, { extras: [{ url: 'https://x.test/c', sha256: 'c'.repeat(64), to: '..' }] })), /path/);
  assert.throws(() => parseManifest(JSON.stringify({ tools: { python: { ...base, platforms: {} } } })), /unknown tool python/);
});

test('the checked-in manifest pins node, bd and git for win-x64 and linux-x64', () => {
  const m = parseManifest(readFileSync(path.join(import.meta.dirname, '..', 'vendor', 'manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(m.tools).sort(), ['bd', 'git', 'node', 'vcredist']);
  for (const k of ['node', 'bd', 'git'] as const) assert.deepEqual(Object.keys(m.tools[k]!.platforms).sort(), ['linux-x64', 'win-x64']);
});

test('R3 the checked-in manifest pins the Visual C++ Redistributable for win-x64 only, as one file', () => {
  const m = parseManifest(readFileSync(path.join(import.meta.dirname, '..', 'vendor', 'manifest.json'), 'utf8'));
  const t = m.tools.vcredist!;
  assert.deepEqual(t.onlyOn, ['win-x64']);
  assert.deepEqual(Object.keys(t.platforms), ['win-x64']);
  const e = t.platforms['win-x64']!;
  assert.equal(e.file, 'vc_redist.x64.exe');
  assert.match(e.url, /^https:\/\/download\.visualstudio\.microsoft\.com\/download\/pr\/[0-9a-f-]+\/[0-9A-F]{64}\/VC_redist\.x64\.exe$/);
  assert.equal(e.url.split('/').at(-2)!.toLowerCase(), e.sha256, 'the versioned URL carries the same SHA256');
});

const REDIST = new TextEncoder().encode('MZ redist');
const redistManifest = (redistSha = sha(REDIST)) =>
  parseManifest(
    JSON.stringify({
      tools: {
        vcredist: {
          name: 'Microsoft Visual C++ Redistributable',
          version: '14',
          licence: 'Microsoft Software License Terms',
          onlyOn: ['win-x64'],
          platforms: { 'win-x64': { url: 'https://x.test/VC_redist.x64.exe', sha256: redistSha, file: 'vc_redist.x64.exe' } },
        },
      },
    }),
  );
const redistDownload = async (url: string) => {
  if (url !== 'https://x.test/VC_redist.x64.exe') throw new Error(`HTTP 404 for ${url}`);
  return REDIST;
};
const noExtract = async () => {
  throw new Error('a single file is not unpacked');
};

test(
  'R3 a single-file pin is saved under its name, unpacked by nobody',
  withVendor(async (dir) => {
    await fetchVendor({ manifest: redistManifest(), platform: 'win-x64', vendorDir: dir, download: redistDownload, extract: noExtract });
    assert.deepEqual(readFileSync(path.join(dir, 'vcredist', 'vc_redist.x64.exe')), Buffer.from(REDIST));
  }),
);

test(
  'R3 a mismatched redistributable is refused and nothing is installed',
  withVendor(async (dir) => {
    await assert.rejects(
      fetchVendor({ manifest: redistManifest('e'.repeat(64)), platform: 'win-x64', vendorDir: dir, download: redistDownload, extract: noExtract }),
      /vcredist: SHA256 mismatch/,
    );
    assert.equal(existsSync(path.join(dir, 'vcredist')), false);
  }),
);

test(
  'R3 a tool pinned only on Windows is skipped on Linux',
  withVendor(async (dir) => {
    await fetchVendor({ manifest: redistManifest(), platform: 'linux-x64', vendorDir: dir, download: redistDownload, extract: noExtract });
    assert.equal(existsSync(path.join(dir, 'vcredist')), false);
  }),
);

test('R3 the manifest is refused when onlyOn names a platform with no pin, or a file entry also gives files', () => {
  const tool = (over: object) => JSON.stringify({ tools: { vcredist: { name: 'V', version: '1', licence: 'L', ...over } } });
  const entry = { url: 'https://x.test/v.exe', sha256: 'c'.repeat(64), file: 'v.exe' };
  assert.throws(() => parseManifest(tool({ onlyOn: ['linux-x64'], platforms: { 'win-x64': entry } })), /onlyOn/);
  assert.throws(() => parseManifest(tool({ platforms: { 'win-x64': { ...entry, files: { a: 'b' } } } })), /files, tree or file/);
  assert.throws(() => parseManifest(tool({ platforms: { 'win-x64': { ...entry, file: '../v.exe' } } })), /path/);
});

test('AT-2 main exits non-zero and names the tool on a mismatch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'strand-fetch-'));
  const errs: string[] = [];
  try {
    const code = await main(['linux-x64'], { manifest: manifest({ nodeSha: 'd'.repeat(64) }), vendorDir: dir, download, extract, err: (l) => errs.push(l), out: () => {} });
    assert.equal(code, 1);
    assert.match(errs.join('\n'), /node: SHA256 mismatch/);
    assert.equal(await main(['solaris-sparc'], { manifest: manifest(), vendorDir: dir, download, extract, err: (l) => errs.push(l), out: () => {} }), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
