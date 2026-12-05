/**
 * Run scripts/e2e/win-update.ps1 in a libvirt Windows VM through the QEMU guest agent (Linux host).
 *
 *   node scripts/e2e/win-vm.ts <setup A.exe> <setup B.exe> [--domain win11]
 *
 * Starts the VM when it is off (and shuts it down again after), serves the two installers, seed-demo.ts and the
 * check script to it over the libvirt network for the length of the run, downloads them inside the guest, runs the
 * check as SYSTEM and prints its output. Exits with the check's exit code. Needs virsh access to the domain, the
 * qemu-guest-agent running in the guest, and the guest able to reach the host's address on the domain's network.
 */
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const args = process.argv.slice(2);
const domainAt = args.indexOf('--domain');
const domain = domainAt >= 0 ? args.splice(domainAt, 2)[1]! : 'win11';
const [setupA, setupB] = args.map((a) => path.resolve(a));
if (!setupA || !setupB) {
  process.stderr.write('usage: node scripts/e2e/win-vm.ts <setup A.exe> <setup B.exe> [--domain win11]\n');
  process.exit(2);
}

const virsh = (...a: string[]): string => execFileSync('virsh', a, { encoding: 'utf8', maxBuffer: 64 << 20 });
const agent = (cmd: object): any => JSON.parse(virsh('qemu-agent-command', domain, JSON.stringify(cmd))).return;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run a PowerShell command in the guest as SYSTEM and wait for it; output is decoded from base64. */
async function guest(command: string, timeoutMs: number): Promise<{ code: number; out: string; err: string }> {
  const { pid } = agent({ execute: 'guest-exec', arguments: { path: 'powershell.exe', arg: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], 'capture-output': true } });
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = agent({ execute: 'guest-exec-status', arguments: { pid } });
    if (s.exited) {
      const d = (b?: string) => (b ? Buffer.from(b, 'base64').toString('utf8') : '');
      return { code: s.exitcode ?? -1, out: d(s['out-data']), err: d(s['err-data']) };
    }
    if (Date.now() > end) throw new Error(`the guest command did not finish within ${timeoutMs} ms`);
    await sleep(1000);
  }
}

async function main(): Promise<number> {
  const files: Record<string, string> = {
    'setup-a.exe': setupA,
    'setup-b.exe': setupB,
    'seed-demo.ts': path.join(ROOT, 'scripts', 'seed-demo.ts'),
    'win-update.ps1': path.join(ROOT, 'scripts', 'e2e', 'win-update.ps1'),
  };
  for (const f of Object.values(files)) if (!existsSync(f)) throw new Error(`missing ${f}`);

  const wasRunning = virsh('domstate', domain).trim() === 'running';
  if (!wasRunning) virsh('start', domain);
  try {
    const end = Date.now() + 180_000;
    for (;;) {
      try {
        agent({ execute: 'guest-ping' });
        break;
      } catch {
        if (Date.now() > end) throw new Error(`the guest agent of ${domain} did not answer within 180 s`);
        await sleep(2000);
      }
    }
    // The host's address on the domain's network is the network's gateway.
    const net = /<source network='([^']+)'/.exec(virsh('dumpxml', domain))?.[1] ?? 'default';
    const hostIp = /<ip address='([^']+)'/.exec(virsh('net-dumpxml', net))?.[1] ?? '192.168.122.1';
    const server = createServer((req, res) => {
      const file = files[(req.url ?? '').replace(/^\//, '')];
      if (!file) return res.writeHead(404).end();
      res.writeHead(200, { 'content-length': statSync(file).size });
      createReadStream(file).pipe(res);
    });
    await new Promise<void>((r) => server.listen(0, hostIp, r));
    const base = `http://${hostIp}:${(server.address() as AddressInfo).port}`;
    try {
      const inbox = 'C:\\strand-e2e-in';
      const fetchAll = Object.keys(files)
        .map((n) => `Invoke-WebRequest -UseBasicParsing -Uri '${base}/${n}' -OutFile '${inbox}\\${n}'`)
        .join('; ');
      console.log(`copying the files to ${domain} from ${base}`);
      const got = await guest(`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; New-Item -ItemType Directory -Force -Path '${inbox}' | Out-Null; ${fetchAll}`, 600_000);
      if (got.code !== 0) throw new Error(`the download in the guest failed (${got.code}): ${got.err || got.out}`);
    } finally {
      server.close();
    }
    console.log('running win-update.ps1 in the guest');
    const r = await guest(
      `& 'C:\\strand-e2e-in\\win-update.ps1' -SetupA 'C:\\strand-e2e-in\\setup-a.exe' -SetupB 'C:\\strand-e2e-in\\setup-b.exe' -Seed 'C:\\strand-e2e-in\\seed-demo.ts'; exit $LASTEXITCODE`,
      900_000,
    );
    process.stdout.write(r.out);
    if (r.err) process.stderr.write(r.err);
    await guest(`Remove-Item -Recurse -Force 'C:\\strand-e2e-in' -ErrorAction SilentlyContinue`, 60_000).catch(() => undefined);
    return r.code;
  } finally {
    if (!wasRunning) virsh('shutdown', domain);
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
