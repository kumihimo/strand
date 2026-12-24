# Checks for Node 24+, then hands over to the cross-platform installer.
$ErrorActionPreference = 'Stop'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Error 'Install Node.js 24 or newer from https://nodejs.org, then run this again.'
  exit 1
}
$major = [int](& node -p "process.versions.node.split('.')[0]")
if ($major -lt 24) {
  Write-Error "Node.js $major is too old. Install 24 or newer from https://nodejs.org, then run this again."
  exit 1
}
& node (Join-Path $PSScriptRoot 'setup.ts') @args
exit $LASTEXITCODE
