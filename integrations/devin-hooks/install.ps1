<#
.SYNOPSIS
  Installs, upgrades, checks or removes the Second Brain hooks in Devin's user
  configuration (%APPDATA%\devin\config.json).

.DESCRIPTION
  The PowerShell installer for Windows. Credentials go to the shared Second
  Brain config file, never into Devin's config or the hook command line. The
  merge preserves unrelated hooks and refuses a commented/trailing-comma JSONC
  config rather than discarding the user's comments.

.PARAMETER WorkerUrl
  Worker origin, e.g. https://your-worker.workers.dev. Prompted for when absent.

.PARAMETER Token
  AUTH_TOKEN for that worker. Prompted for when absent.

.PARAMETER Check
  Prove the hooks reach the Worker and show what they would do.

.PARAMETER Uninstall
  Remove only Second Brain entries. Credentials are left in place.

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
# The platform default config path is merge-config.js's own job; only an
# explicit override is passed down.
$DevinConfig = if ($env:DEVIN_CONFIG_FILE) { $env:DEVIN_CONFIG_FILE } else { "" }
$ConfigDir = Join-Path $HomeDir ".config\second-brain"
$ConfigFile = Join-Path $ConfigDir "config.json"
# SECOND_BRAIN_NODE: absolute path to node.exe, for a computer where node is
# not on PATH (the desktop app's private runtime). It runs this installer's own
# steps and is written into the registered hook command. Unset = `node`.
$Node = if ($env:SECOND_BRAIN_NODE) { $env:SECOND_BRAIN_NODE } else { "node" }
$Mode = "install"
if ($Uninstall) { $Mode = "uninstall" }

if (-not (Get-Command $Node -ErrorAction SilentlyContinue)) {
  Stop-WithError "Error: Node.js is required to run the hook scripts."
}

if ($Check) {
  $env:NODE_USE_ENV_PROXY = if ($env:NODE_USE_ENV_PROXY) { $env:NODE_USE_ENV_PROXY } else { "1" }
  $PSNativeCommandUseErrorActionPreference = $false
  $ErrorActionPreference = "Continue"
  & $Node (Join-Path $HooksDir "check.js")
  exit $LASTEXITCODE
}

if ($Mode -eq "install") {
  $CredentialsUsable = $false
  if (Test-Path $ConfigFile) {
    $PSNativeCommandUseErrorActionPreference = $false
    $ErrorActionPreference = "Continue"
    & $Node (Join-Path $HooksDir "write-credentials.js") --validate $ConfigFile 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $CredentialsUsable = $true }
    $ErrorActionPreference = "Stop"
  }
  if ([string]::IsNullOrWhiteSpace($WorkerUrl) -and [string]::IsNullOrWhiteSpace($Token) -and $CredentialsUsable) {
    Write-Host "Using credentials from $ConfigFile"
  } else {
    if ([string]::IsNullOrWhiteSpace($WorkerUrl) -or [string]::IsNullOrWhiteSpace($Token)) {
      if ([Console]::IsInputRedirected -or -not [Environment]::UserInteractive) {
        Stop-WithError "Usage: .\install.ps1 -WorkerUrl <worker-url> -Token <auth-token>   (no console to prompt on)" 2
      }
      if ([string]::IsNullOrWhiteSpace($WorkerUrl)) {
        $WorkerUrl = Read-Host "Enter your Second Brain worker URL (e.g. https://your-worker.workers.dev)"
      }
      if ([string]::IsNullOrWhiteSpace($Token)) {
        $secure = Read-Host "Enter your AUTH_TOKEN" -AsSecureString
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $Token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
      }
    }
    $WorkerUrl = $WorkerUrl.Trim().TrimEnd("/")
    if ($WorkerUrl -notmatch '^https?://') {
      Stop-WithError "Error: worker URL must start with http:// or https:// (got: $WorkerUrl)"
    }
    New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null
    $env:WORKER_URL = $WorkerUrl
    $env:TOKEN = $Token
    $env:CONFIG_FILE = $ConfigFile
    try {
      $PSNativeCommandUseErrorActionPreference = $false
      $ErrorActionPreference = "Continue"
      & $Node (Join-Path $HooksDir "write-credentials.js")
      $code = $LASTEXITCODE
    } finally {
      $env:TOKEN = $null
      $ErrorActionPreference = "Stop"
    }
    if ($code -ne 0) { Stop-WithError "Error: could not write $ConfigFile" $code }
    Write-Host "Wrote $ConfigFile"
  }
}

$MergeArgs = @((Join-Path $HooksDir "merge-config.js"), "--hooks-dir", $HooksDir, "--mode", $Mode)
if ($DevinConfig) { $MergeArgs = @((Join-Path $HooksDir "merge-config.js"), "--file", $DevinConfig, "--hooks-dir", $HooksDir, "--mode", $Mode) }
$PSNativeCommandUseErrorActionPreference = $false
$ErrorActionPreference = "Continue"
& $Node @MergeArgs
$mergeCode = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($mergeCode -ne 0) { exit $mergeCode }

if ($Mode -eq "uninstall") {
  # Plaintext prompts staged for capture must not outlive the integration.
  # The capture spool is left alone instead: those are sessions the user
  # already chose to save, waiting for a retry - deleting them would lose data.
  # A failure prints its own warning with the path; uninstall still succeeds.
  & $Node (Join-Path $HooksDir "prompt-store.js") --remove-store
  Write-Host "Done. Credentials in $ConfigFile were left in place."
  exit 0
}

Write-Host ""
Write-Host "Done. Second Brain hooks installed for Devin CLI/Desktop."
Write-Host "  SessionStart:      recalls project context before the first local turn"
Write-Host "  UserPromptSubmit:  stores sanitized user turns locally (no network)"
Write-Host "  SessionEnd:        saves the session excerpt (needs Worker 3.0+)"
Write-Host ""
Write-Host "Restart open Devin sessions so they load the new hooks."
Write-Host "Verify with: powershell -File `"$HooksDir\install.ps1`" -Check"
Write-Host "Connect MCP tools with: devin mcp add -s user second-brain <your-worker>/mcp; then run: devin mcp login second-brain"
