import { createRequire } from 'node:module';
import { sentence } from './names.ts';

const SERVICE = 'strand';
/** The keychain service before the rename to Strand (ADR 0021): read when `strand` has no entry. */
const LEGACY_SERVICE = 'sdlc';
const ACCOUNT = 'gitea-token';

/** The OS keychain, behind a seam so tests never touch the real one. `get` gives null when there is no entry. */
export type Keyring = {
  get(service: string, account: string): string | null;
  set(service: string, account: string, value: string): void;
};

type Binding = { Entry: new (service: string, account: string) => { getPassword(): string | null | undefined; setPassword(value: string): void } };

/** The native binding, loaded on first use: on Windows it needs vcruntime140.dll, which a clean PC lacks. */
const loadBinding = (): Binding => createRequire(import.meta.url)('@napi-rs/keyring') as Binding;

/**
 * The OS keychain through `load`, which runs on the first call, not before, so the cockpit and the CLI start
 * on a PC where the binding cannot load. A failed load throws an error that names the runtime to install.
 */
export function osKeyring(load: () => Binding = loadBinding): Keyring {
  let binding: Binding | undefined;
  const entry = (service: string, account: string) => {
    if (!binding) {
      try {
        binding = load();
      } catch (e) {
        throw new Error(
          `The keychain of this computer cannot be used. ${sentence(e instanceof Error ? e.message : String(e))} ` +
            'On Windows, install the Microsoft Visual C++ 2015-2022 x64 Redistributable (the Strand installer offers it).',
          { cause: e },
        );
      }
    }
    return new binding.Entry(service, account);
  };
  return {
    get: (service, account) => entry(service, account).getPassword() ?? null,
    set: (service, account, value) => entry(service, account).setPassword(value),
  };
}

const defaultKeyring = osKeyring();

/**
 * Gitea token: `STRAND_GITEA_TOKEN`, then `SDLC_GITEA_TOKEN`, then the keychain's `strand` entry. With no
 * `strand` entry the old `sdlc` one is read and copied under `strand`; the old entry is kept. Undefined if absent
 * or the keychain is unavailable.
 */
export function getGiteaToken(env: NodeJS.ProcessEnv = process.env, keyring: Keyring = defaultKeyring): string | undefined {
  const fromEnv = env.STRAND_GITEA_TOKEN || env.SDLC_GITEA_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const current = keyring.get(SERVICE, ACCOUNT);
    if (current) return current;
    const legacy = keyring.get(LEGACY_SERVICE, ACCOUNT);
    if (!legacy) return undefined;
    try {
      keyring.set(SERVICE, ACCOUNT, legacy);
    } catch {
      // The copy is a convenience: the old entry still answers next time.
    }
    return legacy;
  } catch {
    return undefined;
  }
}

export function setGiteaToken(token: string, keyring: Keyring = defaultKeyring): void {
  keyring.set(SERVICE, ACCOUNT, token);
}
