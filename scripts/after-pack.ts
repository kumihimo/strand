// electron-builder's afterPack step (ADR 0031): checks the packaged app carries the tools fetched for its
// platform, points the packaged plugin's hooks at the bundled Node and marks the app as packaged. The checkout's
// hooks.json is untouched.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { vendorExe } from '../src/core/vendor.ts';
import { PACKAGED_MARKER } from '../src/host/copy.ts';
import { rewriteHooks } from './hooks-rewrite.ts';

export default async function afterPack(context: { appOutDir: string; electronPlatformName: string }): Promise<void> {
  const platform = context.electronPlatformName as NodeJS.Platform;
  const key = platform === 'win32' ? 'win-x64' : platform === 'linux' ? 'linux-x64' : undefined;
  if (key === undefined) throw new Error(`afterPack: no bundled tools for ${platform}`);
  const app = path.join(context.appOutDir, 'resources', 'app');
  for (const tool of ['node', 'bd', 'git'] as const) {
    const exe = vendorExe(tool, app, platform);
    if (!existsSync(exe)) throw new Error(`afterPack: ${tool} is not in the app (${exe}); run node scripts/fetch-vendor.ts ${key} first`);
    let fetched: string | undefined;
    try {
      fetched = (JSON.parse(readFileSync(path.join(app, 'vendor', tool, '.pin'), 'utf8')) as { platform?: string }).platform;
    } catch {
      fetched = undefined;
    }
    if (fetched !== key) throw new Error(`afterPack: ${tool} was fetched for ${fetched ?? 'an unknown platform'}, not ${key}; run node scripts/fetch-vendor.ts ${key}`);
  }
  const hooks = path.join(app, 'hooks', 'hooks.json');
  writeFileSync(hooks, rewriteHooks(readFileSync(hooks, 'utf8'), platform));
  // Marks an installed app, whose session host runs from a per-version copy (ADR 0037); a checkout has none.
  writeFileSync(path.join(app, PACKAGED_MARKER), '');
}
