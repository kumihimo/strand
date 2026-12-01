// Loaded into every test process by `npm test` (node --test --import). Children copy it through baseEnv().
import { tmpDir } from './fixtures/tmp.ts';

// GitButler records every repo `but` runs in as a project in its own data folder. Tests run `but` in
// process (run() merges over process.env) as well as in children, so point its data folder, on every
// platform, at a throwaway one here, or each run adds its temp repos to the engineer's GitButler.
process.env.E2E_TEST_APP_DATA_DIR = tmpDir('strand-gitbutler-');
