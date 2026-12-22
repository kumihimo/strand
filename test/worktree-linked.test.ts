// Every worktree test once more, in a workspace that git names in another way than Strand does (fixtures/repo.ts).
// Not on Windows: a link there may need a privilege, and the runners' short temp folder (RUNNER~1) does the same to the
// tests themselves.
import { spelling } from './fixtures/repo.ts';

if (process.platform !== 'win32') {
  spelling.linked = true;
  await import('./worktree.test.ts');
  await import('./hooks-worktree.test.ts');
}
