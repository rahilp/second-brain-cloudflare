<#
.SYNOPSIS
  Installs, upgrades, checks or removes the Second Brain extension for Pi.

.DESCRIPTION
  The PowerShell mirror of install.sh, for Windows machines. Pi loads every
  directory under %USERPROFILE%\.pi\agent\extensions (or
  $PI_CODING_AGENT_DIR\extensions) automatically, so this creates a directory
  junction there instead of editing Pi's settings. If a junction cannot be
  created, it copies the extension and the shared core into the extensions
  directory.

  Credentials go to ~/.config/second-brain/config.json (the file the CLI and
  every other Second Brain adapter already use), never into Pi's config.
  Passing a token as a parameter can leave it in shell history; after the first
  install, run this with no parameters to reuse the existing file. Node.js does
  the JSON editing so this script and install.sh cannot drift.

.PARAMETER WorkerUrl
  Worker origin, e.g. https://your-worker.workers.dev. Prompted for when absent.

.PARAMETER Token
  AUTH_TOKEN for that worker. Prompted for when absent.

.PARAMETER Check
  Prove the extension reaches the Worker and show what recall would inject.

.PARAMETER Uninstall
  Remove only our extension link. Credentials are left in place.

.EXAMPLE
  .\install.ps1 -WorkerUrl https://your-worker.workers.dev -Token your-token

.EXAMPLE
  .\install.ps1 -Check

.EXAMPLE
  .\install.ps1 -Uninstall
#>

param(
  [string]$WorkerUrl,
  [string]$Token,
  [switch]$Check,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

function Stop-WithError {
  param([string]$Message, [int]$Code = 1)
  [Console]::Error.WriteLine($Message)
  exit $Code
}

$HooksDir = $PSScriptRoot
$HomeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$ConfigDir = Join-Path $HomeDir ".config/second-brain"
$ConfigFile = Join-Path $ConfigDir "config.json"
$PiAgentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $HomeDir ".pi/agent" }
$ExtensionsDir = Join-Path $PiAgentDir "extensions"
$Target = Join-Path $ExtensionsDir "second-brain"
# SECOND_BRAIN_NODE: absolute path to node.exe, for a computer where node is
# not on PATH (the desktop app's private runtime). It runs this installer's own
# steps, and is saved as "node" in Pi's second-brain.json so the extension's
# bridge scripts use it too. Unset = the Node Pi itself runs on.
$Node = if ($env:SECOND_BRAIN_NODE) { $env:SECOND_BRAIN_NODE } else { "node" }
$Mode = if ($Uninstall) { "uninstall" } else { "install" }

if (-not (Get-Command $Node -ErrorAction SilentlyContinue)) {
  Stop-WithError "Error: Node.js is required to run the extension's bridge scripts."
}

if ($Check) {
  $PSNativeCommandUseErrorActionPreference = $false
  $ErrorActionPreference = "Continue"
  if (-not $env:NODE_USE_ENV_PROXY) { $env:NODE_USE_ENV_PROXY = "1" }
  & $Node (Join-Path $HooksDir "check.cjs")
  exit $LASTEXITCODE
}

function Invoke-NodeScript {
  param([string]$Script)
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("sb-pi-extension-" + [Guid]::NewGuid().ToString("N") + ".js")
  try {
    Set-Content -Path $tmp -Value $Script -Encoding utf8
    $PSNativeCommandUseErrorActionPreference = $false
    $ErrorActionPreference = "Continue"
    & $Node $tmp 2>&1 | Out-Host
    return $LASTEXITCODE
  } finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $tmp
  }
}

$ConfigWriter = @'
const fs = require('fs');
const { WORKER_URL, TOKEN, CONFIG_FILE } = process.env;
let existing = {};
try { existing = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}; } catch {}
const next = { ...existing, workerUrl: WORKER_URL, authToken: TOKEN };
const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, CONFIG_FILE);
'@

function Test-OurInstall {
  if (-not (Test-Path -LiteralPath $Target)) { return $false }
  $package = Join-Path $Target "package.json"
  if (-not (Test-Path -LiteralPath $package)) { return $false }
  try {
    return (Get-Content -Raw -LiteralPath $package) -match '"name"\s*:\s*"second-brain-pi"'
  } catch { return $false }
}

function Remove-OurInstall {
  if (-not (Test-OurInstall)) { return $false }
  $item = Get-Item -LiteralPath $Target -Force
  if ($item.LinkType) {
    # Junction or symlink: remove the link, never its target.
    cmd /c rmdir "$Target" | Out-Null
    return $true
  }
  Remove-Item -Recurse -Force -LiteralPath $Target
  return $true
}
  return $false
}

if ($Mode -eq "uninstall") {
  if (-not (Test-Path -LiteralPath $Target)) {
    Write-Host "Nothing to remove at $Target."
  } elseif (Remove-OurInstall) {
    Write-Host "Removed $Target"
  } else {
    Stop-WithError "Refusing to remove ${Target}: it is not a Second Brain extension."
  }
  Write-Host "Done. Credentials in $ConfigFile were left in place."
  exit 0
}

if (-not $WorkerUrl -or -not $Token) {
  $hasConfig = Test-Path -LiteralPath $ConfigFile
  if ($hasConfig -and -not $WorkerUrl -and -not $Token) {
    Write-Host "Using credentials from $ConfigFile"
  } else {
    if (-not $WorkerUrl) { $WorkerUrl = Read-Host "Enter your Second Brain worker URL (e.g. https://your-worker.workers.dev)" }
    if (-not $Token) {
      $secure = Read-Host "Enter your AUTH_TOKEN" -AsSecureString
      $Token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    }
    $WorkerUrl = $WorkerUrl.TrimEnd("/")
    if ($WorkerUrl -notmatch '^https?://') {
      Stop-WithError "Error: worker URL must start with http:// or https://"
    }
    New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
    $env:WORKER_URL = $WorkerUrl
    $env:TOKEN = $Token
    $env:CONFIG_FILE = $ConfigFile
    $code = Invoke-NodeScript $ConfigWriter
    if ($code -ne 0) { Stop-WithError "Error: could not write $ConfigFile" }
    Write-Host "Wrote $ConfigFile"
  }
}

New-Item -ItemType Directory -Force -Path $ExtensionsDir | Out-Null

if (Test-Path -LiteralPath $Target) {
  if (-not (Remove-OurInstall)) {
    Stop-WithError "Refusing to replace ${Target}: it is not a Second Brain extension."
  }
}

$linked = $false
try {
  New-Item -ItemType Junction -Path $Target -Target $HooksDir -ErrorAction Stop | Out-Null
  $linked = $true
} catch {
  $linked = $false
}

if (-not $linked) {
  # Junction creation can fail on locked-down or non-NTFS setups. Copy the
  # extension and the shared core so resolve-core's second candidate finds it.
  New-Item -ItemType Directory -Force -Path $Target | Out-Null
  Copy-Item -Recurse -Force -Path (Join-Path $HooksDir "*") -Destination $Target
  $coreSource = Join-Path (Split-Path $HooksDir -Parent) "agent-hooks-core"
  if (Test-Path -LiteralPath $coreSource) {
    $coreTarget = Join-Path $Target "agent-hooks-core"
    New-Item -ItemType Directory -Force -Path $coreTarget | Out-Null
    Copy-Item -Recurse -Force -Path (Join-Path $coreSource "*") -Destination $coreTarget
  }
  Write-Host "Copied the extension to $Target (junction unavailable)."
} else {
  Write-Host "Linked $Target -> $HooksDir"
}

if ($env:SECOND_BRAIN_NODE) {
  # Pi may run on a Node that is not the desktop app's private runtime.
  $env:PI_AGENT_DIR = $PiAgentDir
  & $Node (Join-Path $HooksDir "set-node.cjs")
}

if (-not (Test-Path -LiteralPath (Join-Path $Target "index.js"))) {
  Stop-WithError "Error: $Target\index.js is missing after install. Check permissions and re-run."
}

Write-Host "Done. Second Brain extension installed for Pi."
Write-Host "  recall:  once before a session's first model call, again after compaction"
Write-Host "  capture: after a quiet period, when a session compacts, and on shutdown"
Write-Host ""
Write-Host "Reload Pi with /reload (or restart it) so the extension loads."
Write-Host "Verify with: .\install.ps1 -Check"
