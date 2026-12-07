// Loaded into every test process by `npm test` (node --test --import). Children copy it through baseEnv().
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir } from './fixtures/tmp.ts';

// GitButler records every repo `but` runs in as a project in its own data folder. Tests run `but` in
// process (run() merges over process.env) as well as in children, so point its data folder, on every
// platform, at a throwaway one here, or each run adds its temp repos to the engineer's GitButler.
process.env.E2E_TEST_APP_DATA_DIR = tmpDir('strand-gitbutler-');

// bd and its Dolt write to the home folder whatever BEADS_DIR says (~/.beads, ~/.dolt, ~/.config/bd on Linux,
// %APPDATA%\bd on Windows), and send usage metrics unless told not to. Every test, and every child through
// baseEnv(), gets a throwaway home and config folder and metrics off. A test that needs its own home sets it.
const home = tmpDir('strand-home-');
const config = join(home, '.config');
const appData = join(home, 'AppData', 'Roaming');
for (const d of [config, appData, join(home, 'AppData', 'Local')]) mkdirSync(d, { recursive: true });
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: config,
  APPDATA: appData,
  LOCALAPPDATA: join(home, 'AppData', 'Local'),
  DOLT_ROOT_PATH: home,
  BD_DISABLE_METRICS: '1',
});
