/**
 * End-to-end check (Linux): sessions keep running after the AppImage app quits (RFC 0005 section 7, ADR 0037).
 *
 *   node scripts/e2e/appimage-host.ts [release/Strand-<version>.AppImage]
 *
 * Runs the AppImage in a sandbox (HOME, XDG folders, strand config and a demo workspace in a temp folder), so it
 * never touches the real config and runs beside an installed Strand. A stand-in for claude records its pid and
 * arguments and sleeps. The check starts a session through the cockpit API, quits the app, and asserts that the
 * session is still alive, that the host answers for it, and that the host and the session run from the per-version
 * copy, not the AppImage mount, and hold no fd in the mount or the Electron profile, so the mount goes once the app
 * quits. Needs a display (the app opens its window), bd on PATH, and git.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { connectHost } from '../../src/host/client.ts';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostFile, pipePath } from '../../src/host/paths.ts';
import WebSocket from 'ws';
import { ROOT, VERSION, fail, sandbox, seedBuildBead, until } from './sandbox.ts';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exeOf = (pid: number): string => readlinkSync(`/proc/${pid}/exe`);
const ppidOf = (pid: number): number => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1]);
/** Every live pid whose executable is inside dir. */
function pidsUnder(dir: string): number[] {
  const out: number[] = [];
  for (const e of readdirSync('/proc')) {
    if (!/^\d+$/.test(e)) continue;
    try {
      if (exeOf(Number(e)).startsWith(dir + '/')) out.push(Number(e));
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

/** The open fds of pid whose target is one of `paths` or inside one, as `fd -> target`. */
function appFdsOf(pid: number, paths: string[]): string[] {
  const out: string[] = [];
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    let link: string;
    try {
      link = readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue; // closed meanwhile
    }
    if (paths.some((p) => link === p || link.startsWith(p + '/'))) out.push(`${fd} -> ${link}`);
  }
  return out;
}

/** Every live process that uses `dir` (cwd, exe, a mapped file or an fd inside it), with how, for a failure message. */
function usersOf(dir: string): string[] {
  const inside = (p: string) => p === dir || p.startsWith(dir + '/');
  const out: string[] = [];
  for (const e of readdirSync('/proc')) {
    if (!/^\d+$/.test(e)) continue;
    const how: string[] = [];
    const look = (what: string, fn: () => boolean) => {
      try {
        if (fn()) how.push(what);
      } catch {
        // gone, or not ours
      }
    };
    look('cwd', () => inside(readlinkSync(`/proc/${e}/cwd`)));
    look('exe', () => inside(exeOf(Number(e))));
    look('maps', () => readFileSync(`/proc/${e}/maps`, 'utf8').includes(` ${dir}/`));
    look('fd', () => appFdsOf(Number(e), [dir]).length > 0);
    if (how.length === 0) continue;
    let cmd = '?';
    look('', () => ((cmd = readFileSync(`/proc/${e}/cmdline`, 'utf8').replace(/\0/g, ' ').slice(0, 160)), false));
    out.push(`${e} [${how.join(',')}] ${cmd}`);
  }
  return out;
}

/** One page of the app over the DevTools protocol: just enough to call the cockpit API from inside it. */
class CdpPage {
  #ws: WebSocket;
  #next = 1;
  #waiting = new Map<number, (m: { result?: { result?: { value?: unknown }; exceptionDetails?: unknown } }) => void>();
  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.on('message', (d) => {
      const m = JSON.parse(String(d)) as { id?: number; result?: { result?: { value?: unknown }; exceptionDetails?: unknown } };
      if (m.id !== undefined) this.#waiting.get(m.id)?.(m);
    });
  }
  static open(url: string): Promise<CdpPage> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.once('open', () => resolve(new CdpPage(ws)));
      ws.once('error', reject);
    });
  }
  async api(apiPath: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; text: string }> {
    const call = JSON.stringify({ apiPath, method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    const expression = `(async ({ apiPath, method, body }) => { const r = await fetch(apiPath, { method, headers: body ? { 'content-type': 'application/json' } : {}, body }); return { status: r.status, text: await r.text() }; })(${call})`;
    const id = this.#next++;
    const reply = await new Promise<{ result?: { result?: { value?: unknown }; exceptionDetails?: unknown } }>((resolve) => {
      this.#waiting.set(id, resolve);
      this.#ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    this.#waiting.delete(id);
    if (reply.result?.exceptionDetails) fail(`the page could not call ${apiPath}: ${JSON.stringify(reply.result.exceptionDetails)}`);
    return reply.result?.result?.value as { status: number; text: string };
  }
  close(): void {
    this.#ws.close();
  }
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  const appImage = path.resolve(process.argv[2] ?? path.join(ROOT, 'release', `Strand-${VERSION}.AppImage`));
  if (!existsSync(appImage)) fail(`no AppImage at ${appImage}: run npm run build:ui && npm run dist:linux`);

  const s = sandbox();
  const { box, home, configDir, marker, env } = s;
  let app: ChildProcess | undefined;
  let page: CdpPage | undefined;
  let hostPid: number | undefined;
  let ok = false;
  try {
    const bead = await seedBuildBead(s);
    console.log(`seeded ${s.ws}; session bead ${bead}`);

    // The AppImage starts on its own, as from a launcher: a Playwright launch would keep its mount alive. The check
    // attaches to the window over the DevTools protocol (the port file is in the sandbox's profile folder) and calls
    // the API from it, since the app keeps its key in memory.
    app = spawn(appImage, ['--remote-debugging-port=0'], { env, stdio: 'ignore', detached: true });
    const cdpPort = await until('the DevTools port file', 60_000, () => {
      try {
        return readFileSync(path.join(s.profile, 'DevToolsActivePort'), 'utf8').split('\n')[0] || undefined;
      } catch {
        return undefined;
      }
    });
    const target = await until('the cockpit window', 60_000, async () => {
      const list = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
      return list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
    });
    page = await CdpPage.open(target.webSocketDebuggerUrl);
    const p = page;
    await until('the cockpit API', 30_000, async () => ((await p.api('/api/health')).status === 200 ? true : undefined));
    const origin = new URL(target.url).origin;
    const mainPid = await until('the Electron main process', 10_000, () =>
      readdirSync('/proc')
        .filter((e) => /^\d+$/.test(e))
        .map(Number)
        .find((p) => {
          try {
            const cmd = readFileSync(`/proc/${p}/cmdline`, 'utf8');
            return exeOf(p).startsWith('/tmp/.mount_') && cmd.includes('--remote-debugging-port=0') && !cmd.includes('--type=');
          } catch {
            return false;
          }
        }),
    );
    const mount = path.dirname(exeOf(mainPid));
    console.log(`app up: cockpit on ${origin}, AppImage mounted at ${mount}`);

    const res = await until('a session start the cockpit accepts', 30_000, async () => {
      const r = await p.api(`/api/beads/${bead}/session`, { method: 'POST', body: { mode: 'work' } });
      if (r.status === 201) return JSON.parse(r.text) as { terminal: { id: string } };
      if (r.status === 503) return undefined; // the board may still be loading
      fail(`session start answered ${r.status}: ${r.text}`);
    });
    const [claudePid, claudeCwd, ...claudeArgs] = await until('the stand-in claude', 30_000, () => {
      const t = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [];
      return t.length > 2 ? t : undefined;
    });
    const sessionPid = Number(claudePid);
    const host = readHostFile(hostFile(configDir)) ?? fail('no host.json after the session started');
    hostPid = host.pid;
    const copy = path.join(home, '.local', 'share', 'strand', 'host', VERSION);
    console.log(`session ${res.terminal.id}: claude pid ${sessionPid} in ${claudeCwd}; host pid ${hostPid}`);

    // Before the quit: the host and the session's strand work run from the copy, not the mount.
    if (!exeOf(hostPid).startsWith(copy + '/')) fail(`the host runs ${exeOf(hostPid)}, not from ${copy}`);
    const work = ppidOf(sessionPid);
    if (!exeOf(work).startsWith(copy + '/')) fail(`strand work (pid ${work}) runs ${exeOf(work)}, not from ${copy}`);
    const pluginDir = claudeArgs[claudeArgs.indexOf('--plugin-dir') + 1];
    if (!claudeArgs.includes('--plugin-dir') || !pluginDir?.startsWith(copy)) fail(`claude's --plugin-dir is ${pluginDir}, not the copy ${copy}`);

    // None of them holds an fd the app left open: nothing in the mount (the install folder), the AppImage itself
    // or the Electron profile.
    for (const [what, pid] of [['the host', hostPid], ['strand work', work], ['claude', sessionPid]] as const) {
      const bad = appFdsOf(pid, [mount, appImage, s.profile]);
      if (bad.length) fail(`${what} (pid ${pid}) holds the app's files: ${bad.join(', ')}`);
    }
    console.log('host and session hold no fd of the app');

    // Quit the app as the OS would, then wait for the AppImage to exit and its mount to go.
    page.close();
    page = undefined;
    const runtime = app;
    process.kill(mainPid, 'SIGTERM');
    await until('the AppImage to exit', 30_000, () => (runtime.exitCode !== null || runtime.signalCode !== null || !alive(runtime.pid!) ? true : undefined));
    try {
      await until('the AppImage mount to go', 15_000, () => (readFileSync('/proc/mounts', 'utf8').includes(` ${mount} `) ? undefined : true));
    } catch (e) {
      console.log(`still using ${mount}:\n  ${usersOf(mount).join('\n  ') || '(no process found)'}`);
      for (const [what, pid] of [['host', hostPid], ['claude', sessionPid]] as const) {
        const links = readdirSync(`/proc/${pid}/fd`).map((fd) => {
          try {
            return `${fd}=${readlinkSync(`/proc/${pid}/fd/${fd}`)}`;
          } catch {
            return `${fd}=?`;
          }
        });
        console.log(`${what} ${pid} fds: ${links.join(' ')}`);
      }
      const runtimes = readdirSync('/proc').filter((e) => /^\d+$/.test(e) && readFileSync(`/proc/${e}/cmdline`, 'utf8').includes('AppImage'));
      for (const e of runtimes) {
        let links: string[] = [];
        try {
          links = readdirSync(`/proc/${e}/fd`).map((fd) => readlinkSync(`/proc/${e}/fd/${fd}`)).filter((l) => l.startsWith('pipe:'));
        } catch {
          // gone
        }
        console.log(`runtime ${e} (${readFileSync(`/proc/${e}/cmdline`, 'utf8').replace(/\0/g, ' ').slice(0, 80)}) pipes: ${links.join(' ')}`);
      }
      throw e;
    }
    const left = pidsUnder(mount);
    if (left.length) fail(`processes still run from the mount: ${left.join(', ')}`);
    console.log('app quit; mount gone');

    // After the quit: give a dying process time to die, then the session and the host must still be there.
    await new Promise((r) => setTimeout(r, 3000));
    if (!alive(sessionPid)) fail('the session died with the app');
    if (!alive(hostPid)) fail('the host died with the app');
    const client = await connectHost(pipePath({ platform: 'linux', env, configDir, user: userInfo().username }), { key: host.key }, 'control');
    try {
      const list = await client.request('list');
      const text = JSON.stringify(list);
      if (!list.ok || !text.includes(res.terminal.id)) fail(`the host does not list terminal ${res.terminal.id}: ${text}`);
      console.log('host still lists the session');
      await client.request('end').catch(() => undefined);
    } finally {
      client.close();
    }
    ok = true;
  } finally {
    page?.close();
    if (app?.pid && alive(app.pid)) process.kill(-app.pid, 'SIGKILL');
    if (hostPid && alive(hostPid)) process.kill(hostPid, 'SIGTERM');
    for (const p of pidsUnder(box)) process.kill(p, 'SIGKILL');
    if (ok) rmSync(box, { recursive: true, force: true });
    else console.error(`sandbox kept for inspection: ${box}`);
  }
  console.log('PASS: sessions keep running after the AppImage app quits');
}

main().catch((e) => {
  console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
