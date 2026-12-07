// Closing the descriptors the session host inherits from whatever started it. Electron's main process opens
// files without close-on-exec (its .pak files, the V8 snapshot, GPU devices, Chromium sockets, the profile's
// LOCK files), so a host it spawns holds them, and so does every session under the host: the install folder,
// the profile and an AppImage mount stay busy after the app quits. run.ts calls this before it loads anything
// else. Imports only node: modules, so nothing the host loads has opened a descriptor of its own yet.
import { closeSync, fstatSync, readdirSync, readlinkSync } from 'node:fs';

/** One open descriptor and what it points at: a Linux /proc link (`/path`, `socket:[n]`, `pipe:[n]`, `anon_inode:...`). */
export type OpenFd = { fd: number; link: string };

/**
 * The inherited descriptors to close: above stdio, not in `keep`, and naming a file, directory or device (an
 * absolute path), a socket, or one end of a pipe whose other end this process does not hold. Node's own pipes
 * (libuv's signal and wakeup pipes) always have both ends here; a lone end came from the parent, such as the
 * AppImage runtime's keepalive pipe, which keeps the app's mount until every holder exits. Anonymous inodes
 * (Node's own epoll, eventfd, io_uring) stay. Node marks every descriptor close-on-exec as it starts, inherited
 * ones too, so that flag cannot tell them apart.
 */
export function inheritedToClose(fds: readonly OpenFd[], keep: ReadonlySet<number> = new Set()): number[] {
  const ends = new Map<string, number>();
  for (const { link } of fds) if (/^pipe:\[\d+\]$/.test(link)) ends.set(link, (ends.get(link) ?? 0) + 1);
  const lonePipe = (link: string) => ends.get(link) === 1;
  return fds
    .filter(({ fd, link }) => fd > 2 && !keep.has(fd) && (link.startsWith('/') || link.startsWith('socket:') || lonePipe(link)))
    .map(({ fd }) => fd)
    .sort((a, b) => a - b);
}

/** The descriptors Node itself was handed: the IPC channel of a fork, when there is one. */
export function nodeOwnFds(env: NodeJS.ProcessEnv): Set<number> {
  const keep = new Set<number>();
  const channel = env.NODE_CHANNEL_FD;
  if (channel !== undefined && /^\d+$/.test(channel)) keep.add(Number(channel));
  return keep;
}

/** What `fstat` says a descriptor is, spelled as a Linux /proc link, for macOS where /dev/fd has no links. */
export function linkFromStat(st: { isSocket(): boolean; isFIFO(): boolean; isFile(): boolean; isDirectory(): boolean; isCharacterDevice(): boolean; isBlockDevice(): boolean }): string {
  if (st.isSocket()) return 'socket:';
  if (st.isFIFO()) return 'pipe:';
  if (st.isFile() || st.isDirectory() || st.isCharacterDevice() || st.isBlockDevice()) return '/';
  // A kqueue or anything else Node may own.
  return 'anon_inode:';
}

/** This process's open descriptors, or none where they cannot be listed. */
function openFds(platform: NodeJS.Platform): OpenFd[] {
  const dir = platform === 'linux' ? '/proc/self/fd' : platform === 'darwin' ? '/dev/fd' : undefined;
  if (!dir) return [];
  const out: OpenFd[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^\d+$/.test(name)) continue;
    const fd = Number(name);
    try {
      // The listing's own descriptor is closed by now, so it fails here and is skipped.
      out.push({ fd, link: platform === 'linux' ? readlinkSync(`${dir}/${name}`) : linkFromStat(fstatSync(fd)) });
    } catch {
      // Gone.
    }
  }
  return out;
}

/**
 * Close every inherited descriptor `inheritedToClose` picks, on Linux and macOS; returns the ones closed. Windows
 * needs nothing: a handle passes to a child only when it was made inheritable, and the launcher hands the host
 * just its log as stdio. Never throws: a host that keeps a stray descriptor still runs.
 */
export function closeInheritedFds(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): number[] {
  const closed: number[] = [];
  try {
    for (const fd of inheritedToClose(openFds(platform), nodeOwnFds(env))) {
      try {
        closeSync(fd);
        closed.push(fd);
      } catch {
        // Closed meanwhile.
      }
    }
  } catch {
    // The listing failed: keep them all.
  }
  return closed;
}
