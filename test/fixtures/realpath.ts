import { realpathSync } from 'node:fs';

/** Run `fn` with a stand-in for the real path lookup, which gets each path and the real lookup. Returns every path asked for. */
export async function withRealpath(fake: (path: string, real: (path: string) => string) => string, fn: () => unknown): Promise<string[]> {
  const real = realpathSync.native;
  const asked: string[] = [];
  const stand = (path: string) => {
    asked.push(path);
    return fake(path, (p) => real(p));
  };
  Object.assign(realpathSync, { native: stand });
  try {
    await fn();
  } finally {
    Object.assign(realpathSync, { native: real });
  }
  return asked;
}

export const failWith = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};
