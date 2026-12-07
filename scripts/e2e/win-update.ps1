# End-to-end check (Windows): an update installs over the app while a session runs, and the session keeps running on
# the old version's per-version copy (RFC 0005 section 7, ADR 0037).
#
#   powershell -ExecutionPolicy Bypass -File win-update.ps1 -SetupA Strand-Setup-0.1.4.exe -SetupB Strand-Setup-0.1.5.exe -Seed seed-demo.ts
#
# Meant for a throwaway Windows VM; scripts/e2e/win-vm.ts runs it there through the QEMU guest agent. It does what
# the app does, without its window: installs build A silently, starts A's cockpit server as main does, starts a session
# through the cockpit API (a stand-in for claude records its pid and sleeps), stops the cockpit as a quit would, then
# runs build B's installer silently as the updater does on quit. It passes when B's installer succeeds, the install
# folder holds B, the session and the host are still alive and run from A's copy, the host still lists the session,
# and Defender logged no detection since the start. LOCALAPPDATA, APPDATA and the strand config are sandboxed.
param(
  [Parameter(Mandatory)] [string] $SetupA,
  [Parameter(Mandatory)] [string] $SetupB,
  [Parameter(Mandatory)] [string] $Seed
)
$ErrorActionPreference = 'Stop'
$started = Get-Date
$box = Join-Path $env:SystemDrive ('strand-e2e-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$install = Join-Path $box 'app'
$local = Join-Path $box 'local'
$ws = Join-Path $box 'ws'
$config = Join-Path $ws '.config'
$marker = Join-Path $box 'claude.txt'
New-Item -ItemType Directory -Force -Path $box, $local, (Join-Path $box 'roaming'), (Join-Path $box 'home') | Out-Null
$cockpit = $null
$hostPid = $null
$ok = $false

function Fail([string] $msg) { throw $msg }
function Until([string] $what, [int] $seconds, [scriptblock] $probe) {
  $end = (Get-Date).AddSeconds($seconds)
  while ($true) {
    $v = & $probe
    if ($v) { return $v }
    if ((Get-Date) -gt $end) { Fail "timed out after $seconds s waiting for $what" }
    Start-Sleep -Milliseconds 250
  }
}
function Alive([int] $id) { return [bool](Get-Process -Id $id -ErrorAction SilentlyContinue) }
function ExeOf([int] $id) { return (Get-CimInstance Win32_Process -Filter "ProcessId=$id").ExecutablePath }
function ParentOf([int] $id) { return [int](Get-CimInstance Win32_Process -Filter "ProcessId=$id").ParentProcessId }
function Install([string] $setup) {
  # /D= must come last and unquoted: NSIS takes the rest of the line as the folder.
  $p = Start-Process -FilePath $setup -ArgumentList '--updated', '/S', "/D=$install" -Wait -PassThru
  if ($p.ExitCode -ne 0) { Fail "$setup exited $($p.ExitCode)" }
}
function AppVersion { return (Get-Content -Raw (Join-Path $install 'resources\app\package.json') | ConvertFrom-Json).version }

try {
  Install $SetupA
  $app = Join-Path $install 'resources\app'
  $versionA = AppVersion
  $node = Join-Path $app 'vendor\node\node.exe'
  Write-Output "installed A ($versionA) in $install"

  # The child processes' environment: sandboxed data folders, the demo workspace and the stand-in claude.
  $env:LOCALAPPDATA = $local
  $env:APPDATA = Join-Path $box 'roaming'
  $env:USERPROFILE = Join-Path $box 'home'
  $env:HOME = $env:USERPROFILE
  $env:STRAND_WORKSPACE = $ws
  $env:STRAND_CONFIG_DIR = $config
  $env:STRAND_COCKPIT_PORT = '0'
  $env:STRAND_NO_UPDATE = '1'
  $env:BD_NON_INTERACTIVE = '1'
  $env:E2E_TEST_APP_DATA_DIR = Join-Path $box 'gitbutler'
  $env:GIT_AUTHOR_NAME = 'Strand E2E'; $env:GIT_COMMITTER_NAME = 'Strand E2E'
  $env:GIT_AUTHOR_EMAIL = 'e2e@strand.invalid'; $env:GIT_COMMITTER_EMAIL = 'e2e@strand.invalid'
  foreach ($k in 'BEADS_DIR', 'BEADS_ACTOR') { Remove-Item "env:$k" -ErrorAction SilentlyContinue }
  $env:PATH = (Join-Path $app 'vendor\node') + ';' + (Join-Path $app 'vendor\bd') + ';' + (Join-Path $app 'vendor\git\cmd') + ';' + $env:PATH

  $fake = Join-Path $box 'claude.ps1'
  @"
if (`$args[0] -eq '--version') { '2.0.0 (Claude Code)'; exit 0 }
Set-Content -Path '$marker' -Value (@(`$PID, (Get-Location).Path) + `$args)
Start-Sleep -Seconds 3600
"@ | Set-Content -Path $fake
  "@powershell -NoProfile -ExecutionPolicy Bypass -File `"$fake`" %*" | Set-Content -Path (Join-Path $box 'claude.cmd') -Encoding ascii
  $env:STRAND_CLAUDE_PATH = Join-Path $box 'claude.cmd'

  # seed-demo.ts imports ../src/...: run it from beside the app's src.
  New-Item -ItemType Directory -Force -Path (Join-Path $app 'scripts') | Out-Null
  Copy-Item $Seed (Join-Path $app 'scripts\seed-demo.ts')
  $seeded = & $node (Join-Path $app 'scripts\seed-demo.ts') $ws 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { Fail "seed-demo failed:`n$seeded" }
  $bead = [regex]::Match($seeded, '\bbuild=(\S+)').Groups[1].Value
  if (-not $bead) { Fail "no build bead in the seed output:`n$seeded" }
  Write-Output "seeded $ws; session bead $bead"

  # The app runs the cockpit server in its main process (ADR 0036). Without its window, A's own startAppServer runs
  # under A's Node, as main calls it, with a key made here and passed in the environment, never on a command line.
  $appUrl = 'file:///' + $app.Replace('\', '/')
  $serve = Join-Path $box 'serve.mts'
  @"
import { buildCtx } from '$appUrl/src/cli/ctx.ts';
import { startAppServer } from '$appUrl/src/cockpit/app-server.ts';
const s = await startAppServer({ ctx: buildCtx(process.env), token: process.env.STRAND_E2E_KEY!, port: 0 });
console.log(s.port);
setInterval(() => {}, 1 << 30);
"@ | Set-Content -Path $serve
  $key = -join (1..32 | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
  $env:STRAND_E2E_KEY = $key
  $cockpit = Start-Process -FilePath $node -ArgumentList "`"$serve`"" `
    -RedirectStandardOutput (Join-Path $box 'cockpit.out') -RedirectStandardError (Join-Path $box 'cockpit.err') -PassThru -WindowStyle Hidden
  Remove-Item env:STRAND_E2E_KEY
  $port = Until 'the cockpit server port' 60 {
    $f = Join-Path $box 'cockpit.out'
    if (Test-Path $f) { $m = [regex]::Match((Get-Content -Raw $f) + '', '(?m)^(\d+)\s*$'); if ($m.Success) { $m.Groups[1].Value } }
  }
  $url = "http://127.0.0.1:$port"
  # The key header the cockpit also accepts: Windows PowerShell 5.1 silently drops a Cookie given in -Headers.
  $headers = @{ 'x-strand-key' = $key; Origin = $url }
  Write-Output "cockpit up on $url"

  $res = Until 'a session start the cockpit accepts' 120 {
    try {
      Invoke-RestMethod -Method Post -Uri "$url/api/beads/$bead/session" -Headers $headers -ContentType 'application/json' -Body '{"mode":"work"}'
    } catch {
      $code = $_.Exception.Response.StatusCode.value__
      if ($code -ne 503) { Fail "session start answered ${code}: $($_.ErrorDetails.Message)" }
      $null
    }
  }
  $lines = Until 'the stand-in claude' 60 { if (Test-Path $marker) { $l = @(Get-Content $marker); if ($l.Count -gt 2) { , $l } } }
  $sessionPid = [int]$lines[0]
  $claudeArgs = $lines[2..($lines.Count - 1)]
  $hostInfo = Get-Content -Raw (Join-Path $config 'host.json') | ConvertFrom-Json
  $hostPid = [int]$hostInfo.pid
  $copyA = Join-Path $local "strand\host\$versionA"
  Write-Output "session $($res.terminal.id): claude pid $sessionPid; host pid $hostPid"

  # Before the update: the host and the session's strand work run from A's copy, not the install folder.
  if (-not (ExeOf $hostPid).StartsWith($copyA + '\')) { Fail "the host runs $(ExeOf $hostPid), not from $copyA" }
  $work = $sessionPid
  while ($work -and -not ((ExeOf $work) -like '*\node.exe')) { $work = ParentOf $work }
  if (-not $work -or -not (ExeOf $work).StartsWith($copyA + '\')) { Fail "strand work runs $(ExeOf $work), not from $copyA" }
  $i = [array]::IndexOf($claudeArgs, '--plugin-dir')
  if ($i -lt 0 -or -not $claudeArgs[$i + 1].StartsWith($copyA)) { Fail "claude's --plugin-dir is $($claudeArgs[$i + 1]), not the copy $copyA" }

  # Quit, as the app does: its cockpit server goes. Then the update installs, as the updater does on quit.
  Stop-Process -Id $cockpit.Id -Force
  Until 'the cockpit to exit' 30 { -not (Alive $cockpit.Id) } | Out-Null
  Install $SetupB
  $versionB = AppVersion
  if ($versionB -eq $versionA) { Fail "the install folder still holds $versionA after B's installer" }
  Write-Output "installed B ($versionB) over A while the session ran"

  Start-Sleep -Seconds 3
  if (-not (Alive $sessionPid)) { Fail 'the session died in the update' }
  if (-not (Alive $hostPid)) { Fail 'the host died in the update' }
  if (-not (Test-Path (Join-Path $copyA 'complete'))) { Fail "A's copy $copyA is gone" }
  $list = Join-Path $box 'list.mts'
  @"
import { connectHost } from 'file:///$($copyA.Replace('\', '/'))/src/host/client.ts';
import { pipePath } from 'file:///$($copyA.Replace('\', '/'))/src/host/paths.ts';
import { userInfo } from 'node:os';
const c = await connectHost(pipePath({ platform: 'win32', env: process.env, configDir: process.argv[2], user: userInfo().username }), { key: process.argv[3] }, 'control');
console.log(JSON.stringify(await c.request('list')));
c.close();
"@ | Set-Content -Path $list
  $listed = & (Join-Path $copyA 'vendor\node\node.exe') $list $config $hostInfo.key 2>&1 | Out-String
  if (-not $listed.Contains($res.terminal.id)) { Fail "the host does not list terminal $($res.terminal.id): $listed" }
  Write-Output 'host still lists the session'

  $threats = @(Get-MpThreatDetection -ErrorAction SilentlyContinue | Where-Object { $_.InitialDetectionTime -ge $started })
  if ($threats.Count) { Fail "Defender detected: $($threats | ForEach-Object { $_.Resources } | Out-String)" }
  $rtp = (Get-MpComputerStatus).RealTimeProtectionEnabled
  Write-Output "Defender: no detection (real-time protection $rtp)"
  $ok = $true
} finally {
  if ($cockpit -and (Alive $cockpit.Id)) { Stop-Process -Id $cockpit.Id -Force -ErrorAction SilentlyContinue }
  if ($hostPid -and (Alive $hostPid)) { & taskkill /PID $hostPid /T /F | Out-Null }
  Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($box) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($box) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($ok) {
    $un = Join-Path $install 'Uninstall Strand.exe'
    if (Test-Path $un) { Start-Process -FilePath $un -ArgumentList '/S' -Wait | Out-Null }
    Remove-Item -Recurse -Force $box -ErrorAction SilentlyContinue
  } else {
    Write-Output "sandbox kept for inspection: $box"
  }
}
if ($ok) { Write-Output 'PASS: an update installs while a session runs, and the session keeps running on the old copy' } else { exit 1 }
