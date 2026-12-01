// The session host's entry, started detached by the launcher:
//   node src/host/run.ts --config-dir <abs dir> --root <abs dir> [--idle-ms <n>]
// It only calls main, so the host starts however the path to it is spelled (a symlink, a drive letter's case).
import { main } from './main.ts';

void main(process.argv.slice(2));
