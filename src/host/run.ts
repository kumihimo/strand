// The session host's entry, started detached by the launcher:
//   node src/host/run.ts --config-dir <abs dir> --root <abs dir> [--idle-ms <n>]
// It first closes the descriptors it inherited from the app (fds.ts), before main and the rest of the host
// load, then calls main, so the host starts however the path to it is spelled (a symlink, a drive letter's case).
import { closeInheritedFds } from './fds.ts';

closeInheritedFds();
const { main } = await import('./main.ts');
void main(process.argv.slice(2));
