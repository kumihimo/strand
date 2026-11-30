import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getGiteaToken, osKeyring, setGiteaToken } from '../src/core/secrets.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import type { Keyring } from '../src/core/secrets.ts';

/** An in-memory keyring keyed by `service/account`; `fail` makes every call throw, like a locked keychain. */
function memory(seed: Record<string, string> = {}, fail = false): Keyring & { store: Map<string, string> } {
  const store = new Map(Object.entries(seed));
  return {
    store,
    get(service, account) {
      if (fail) throw new Error('locked');
      return store.get(`${service}/${account}`) ?? null;
    },
    set(service, account, value) {
      if (fail) throw new Error('locked');
      store.set(`${service}/${account}`, value);
    },
  };
}

test('the token is read from the strand service', () => {
  const k = memory({ 'strand/gitea-token': 'new', 'sdlc/gitea-token': 'old' });
  assert.equal(getGiteaToken({}, k), 'new');
});

test('with no strand entry the sdlc entry is read, written under strand and left in place', () => {
  const k = memory({ 'sdlc/gitea-token': 'old' });
  assert.equal(getGiteaToken({}, k), 'old');
  assert.equal(k.store.get('strand/gitea-token'), 'old');
  assert.equal(k.store.get('sdlc/gitea-token'), 'old');
});

test('STRAND_GITEA_TOKEN wins, then SDLC_GITEA_TOKEN, before the keychain', () => {
  const k = memory({ 'strand/gitea-token': 'kc' });
  assert.equal(getGiteaToken({ STRAND_GITEA_TOKEN: 'a', SDLC_GITEA_TOKEN: 'b' }, k), 'a');
  assert.equal(getGiteaToken({ SDLC_GITEA_TOKEN: 'b' }, k), 'b');
});

test('no entry, or an unavailable keychain, gives undefined', () => {
  assert.equal(getGiteaToken({}, memory()), undefined);
  assert.equal(getGiteaToken({}, memory({}, true)), undefined);
});

test('a failed copy to strand still returns the old token', () => {
  const k = memory({ 'sdlc/gitea-token': 'old' });
  const ro: Keyring = { get: k.get, set: () => { throw new Error('read only'); } };
  assert.equal(getGiteaToken({}, ro), 'old');
});

test('setGiteaToken writes under strand only', () => {
  const k = memory();
  setGiteaToken('t', k);
  assert.deepEqual([...k.store], [['strand/gitea-token', 't']]);
});

// A PC without the Microsoft Visual C++ runtime cannot load @napi-rs/keyring's Windows binding. The cockpit
// and the CLI must still start: the keyring is loaded only when a token is read or written.
const NO_KEYRING = `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@napi-rs/keyring') throw new Error('The specified module could not be found (vcruntime140.dll)');
    return next(specifier, context);
  },
});
const root = new URL('../', ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'x')).href)});
await import(new URL('src/cockpit/model.ts', root).href);
await import(new URL('src/cli/ctx.ts', root).href);
const { getGiteaToken, setGiteaToken } = await import(new URL('src/core/secrets.ts', root).href);
let set = '';
try { setGiteaToken('t'); } catch (e) { set = e.message; }
console.log(JSON.stringify({ token: getGiteaToken({}) ?? null, set }));
`;

test('R1 the cockpit and CLI import without the keyring binding, and the token reads as absent', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'strand-nokeyring-'));
  try {
    const env = { ...baseEnv(), HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, STRAND_WORKSPACE: home };
    const r = await runWith(process.execPath, ['--input-type=module', '-e', NO_KEYRING], { env });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
    assert.equal(out.token, null);
    assert.match(out.set, /Microsoft Visual C\+\+ 2015-2022 x64 Redistributable/, 'R2 setGiteaToken names the runtime');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('R2 a keyring that cannot load gives no token, and storing one names the Visual C++ runtime', () => {
  const k = osKeyring(() => {
    throw new Error('vcruntime140.dll was not found');
  });
  assert.equal(getGiteaToken({}, k), undefined);
  assert.throws(() => setGiteaToken('t', k), /keychain could not load: vcruntime140\.dll was not found[\s\S]*Microsoft Visual C\+\+ 2015-2022 x64 Redistributable/);
});
