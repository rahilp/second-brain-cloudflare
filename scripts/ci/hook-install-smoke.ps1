<#
.SYNOPSIS
  CI smoke test for the Claude Code hook installer on Windows.

.DESCRIPTION
  Runs integrations/claude-code-hooks/install.ps1 the way the desktop app does
  (powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ...)
  against a throwaway USERPROFILE, then checks:

    1. settings.json is valid JSON and holds our SessionStart/SessionEnd entries
       next to whatever was already there, and no credential.
    2. A second run changes nothing (idempotent); -Uninstall removes only ours.
    3. The registered SessionStart command actually runs, with no credentials
       configured, the way Claude Code starts it, in every shell it may use:
       Git Bash (its default on Windows), Windows PowerShell 5.1 and PowerShell 7
       (its fallback when Git Bash is missing). Each shell is tried with the
       plain `node` form and with SECOND_BRAIN_NODE pointing at a node.exe inside
       a folder with a space in its name (the form the desktop app writes).

  Nothing outside the temp folder is touched: USERPROFILE, HOME, APPDATA and
  LOCALAPPDATA all point into it. No real credential is used; the dummy URL
  and token never leave the machine. ASCII only (PowerShell 5.1 reads a script
  with no byte-order mark in the system code page).
#>
$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$hooksDir = Join-Path $repo "integrations/claude-code-hooks"
$installer = Join-Path $hooksDir "install.ps1"

$base = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$sandbox = Join-Path $base ("sb-hook-smoke-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
$userHome = Join-Path $sandbox "home"
New-Item -ItemType Directory -Force -Path $userHome | Out-Null

# Everything below that starts a process inherits this environment.
$env:USERPROFILE = $userHome
$env:HOME = $userHome
$env:APPDATA = Join-Path $userHome "AppData/Roaming"
$env:LOCALAPPDATA = Join-Path $userHome "AppData/Local"
foreach ($v in @("SECOND_BRAIN_URL", "SECOND_BRAIN_TOKEN", "SECOND_BRAIN_NODE", "CLAUDE_SETTINGS_FILE", "SECOND_BRAIN_HOOK_RECALL")) {
  Remove-Item -ErrorAction SilentlyContinue "Env:$v"
}

$settingsFile = Join-Path $userHome ".claude/settings.json"
$configFile = Join-Path $userHome ".config/second-brain/config.json"

$failures = New-Object System.Collections.ArrayList
$report = New-Object System.Collections.ArrayList

function Check {
  param([bool]$Ok, [string]$What)
  if ($Ok) { Write-Host "  ok    $What" } else { Write-Host "  FAIL  $What"; [void]$failures.Add($What) }
}

# CRT-style quoting, which is what a Node child_process.spawn does with an
# argument on Windows.
function Quote-Arg {
  param([string]$Arg)
  '"' + ($Arg -replace '"', '\"') + '"'
}

function Invoke-Native {
  param([string]$File, [string[]]$Arguments, [string]$StdIn = "", [int]$TimeoutSec = 90)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $File
  $psi.Arguments = ($Arguments | ForEach-Object { Quote-Arg $_ }) -join " "
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  $p.StandardInput.Write($StdIn)
  $p.StandardInput.Close()
  if (-not $p.WaitForExit($TimeoutSec * 1000)) {
    try { $p.Kill() } catch {}
    return [pscustomobject]@{ Code = -1; Out = ""; Err = "timed out after $TimeoutSec s" }
  }
  [pscustomobject]@{ Code = $p.ExitCode; Out = $outTask.Result; Err = $errTask.Result }
}

function Install-Hooks {
  param([string[]]$Extra = @())
  Invoke-Native "powershell.exe" (@("-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", $installer) + $Extra)
}

function Read-Settings { Get-Content -Raw -Path $settingsFile | ConvertFrom-Json }

try {
  # --- 1. install into a settings.json that already has other content ---------
  Write-Host "== install (first run, existing settings preserved)"
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $settingsFile) | Out-Null
  $seed = @{
    model = "sonnet"
    hooks = @{
      PreToolUse = @(@{ matcher = "Bash"; hooks = @(@{ type = "command"; command = "echo foreign-hook" }) })
    }
  } | ConvertTo-Json -Depth 10
  # Windows PowerShell 5.1's `-Encoding utf8` writes a byte-order mark, as Notepad
  # does, so this is the file a Windows user's settings.json really looks like.
  Set-Content -Path $settingsFile -Value $seed -Encoding utf8

  $r = Install-Hooks @("-WorkerUrl", "http://127.0.0.1:9", "-Token", "ci-dummy-token-not-a-secret")
  Write-Host $r.Out
  if ($r.Err) { Write-Host $r.Err }
  Check ($r.Code -eq 0) "install.ps1 exits 0 (got $($r.Code))"

  $raw = Get-Content -Raw -Path $settingsFile
  $parsed = $null
  try { $parsed = $raw | ConvertFrom-Json; Check $true "settings.json is valid JSON" } catch { Check $false "settings.json is valid JSON ($($_.Exception.Message))" }
  if ($parsed) {
    Check ($parsed.model -eq "sonnet") "an unrelated setting survives"
    Check (@($parsed.hooks.PreToolUse).Count -eq 1) "another tool's hook survives"
    $start = @($parsed.hooks.SessionStart)
    $end = @($parsed.hooks.SessionEnd)
    Check ($start.Count -eq 1) "one SessionStart entry"
    Check ($end.Count -eq 1) "one SessionEnd entry"
    if ($start.Count -ge 1 -and $end.Count -ge 1) {
      Check ($start[0].hooks[0].command -like "*claude-code-hooks/session-start.js*") "SessionStart runs session-start.js"
      Check ($end[0].hooks[0].command -like "*claude-code-hooks/session-end.js*") "SessionEnd runs session-end.js"
      Check ($end[0].hooks[0].timeout -eq 30) "SessionEnd has its 30 s timeout"
      Check ($start[0].matcher -eq "startup|clear|compact") "SessionStart matcher is set"
    }
  }
  Check ($raw -notmatch "ci-dummy-token") "the token is not in settings.json"
  Check (Test-Path $configFile) "credentials went to config.json"

  # --- 2. idempotent; uninstall removes only ours -----------------------------
  Write-Host "== install (second run)"
  $r = Install-Hooks
  Check ($r.Code -eq 0) "second install exits 0 (got $($r.Code))"
  $raw2 = Get-Content -Raw -Path $settingsFile
  Check ($raw2 -ceq $raw) "second install leaves settings.json byte-for-byte unchanged"

  Write-Host "== uninstall"
  $r = Install-Hooks @("-Uninstall")
  Check ($r.Code -eq 0) "uninstall exits 0 (got $($r.Code))"
  $after = Read-Settings
  Check ($null -eq $after.hooks.SessionStart -and $null -eq $after.hooks.SessionEnd) "uninstall removes our entries"
  Check (@($after.hooks.PreToolUse).Count -eq 1) "uninstall keeps the other tool's hook"

  # --- 3. run the registered command the way Claude Code would ----------------
  Remove-Item -Force $configFile   # no credentials anywhere
  $nodeSource = (Get-Command node).Source
  $spaced = Join-Path $sandbox "Node JS runtime"
  New-Item -ItemType Directory -Force -Path $spaced | Out-Null
  Copy-Item $nodeSource (Join-Path $spaced "node.exe")
  $privateNode = (Join-Path $spaced "node.exe")

  $gitBash = @("$env:ProgramFiles\Git\bin\bash.exe", "${env:ProgramFiles(x86)}\Git\bin\bash.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
  $shells = New-Object System.Collections.ArrayList
  if ($gitBash) { [void]$shells.Add(@{ Name = "Git Bash"; File = $gitBash; Args = @("-c") }) }
  [void]$shells.Add(@{ Name = "Windows PowerShell 5.1"; File = "powershell.exe"; Args = @("-NoProfile", "-NonInteractive", "-Command") })
  if (Get-Command pwsh -ErrorAction SilentlyContinue) {
    [void]$shells.Add(@{ Name = "PowerShell 7"; File = (Get-Command pwsh).Source; Args = @("-NoProfile", "-NonInteractive", "-Command") })
  }
  Check ($null -ne $gitBash) "Git Bash is installed on this runner"

  $payload = (@{ hook_event_name = "SessionStart"; source = "startup"; session_id = "ci-smoke"; cwd = $sandbox } | ConvertTo-Json -Compress)

  foreach ($form in @("plain node", "private node.exe in a folder with a space")) {
    if ($form -eq "plain node") { Remove-Item -ErrorAction SilentlyContinue "Env:SECOND_BRAIN_NODE" } else { $env:SECOND_BRAIN_NODE = $privateNode }
    Write-Host "== SessionStart command, $form"
    $r = Install-Hooks @("-WorkerUrl", "http://127.0.0.1:9", "-Token", "ci-dummy-token-not-a-secret")
    Check ($r.Code -eq 0) "install ($form) exits 0 (got $($r.Code))"
    $hook = (Read-Settings).hooks.SessionStart[0].hooks[0]
    $cmd = $hook.command
    $declared = if ($hook.shell) { [string]$hook.shell } else { "(default)" }
    Write-Host "  command: $cmd"
    Write-Host "  shell:   $declared"
    if ($form -ne "plain node") {
      # A quoted path in command position is a parse error in PowerShell, and the
      # `& "..."` that fixes it is a parse error in bash, so the entry has to say
      # which shell it is written for.
      Check ($declared -eq "powershell" -and $cmd.StartsWith("& ")) "a private node.exe is registered as a PowerShell command (& call, shell: powershell)"
    }
    Remove-Item -Force $configFile   # the hook must cope with no credentials

    foreach ($sh in $shells) {
      # Claude Code starts an entry in the shell it names; the others do not apply.
      $applies = ($declared -eq "(default)") -or ($declared -eq "powershell" -and $sh.Name -ne "Git Bash")
      if (-not $applies) { continue }
      $run = Invoke-Native $sh.File ($sh.Args + @($cmd)) $payload
      $ok = ($run.Code -eq 0 -and $run.Out.Trim() -eq "")
      $line = "{0} / {1}: exit {2}{3}" -f $sh.Name, $form, $run.Code, $(if ($run.Err.Trim()) { " - " + ($run.Err.Trim() -split "`r?`n")[0] } else { "" })
      Write-Host "  $line"
      [void]$report.Add([pscustomobject]@{ Shell = $sh.Name; Form = $form; Ok = $ok; Detail = $line })
    }
  }
  Remove-Item -ErrorAction SilentlyContinue "Env:SECOND_BRAIN_NODE"

  # With a credential for a port nothing listens on, the hook must fail without
  # blocking (any exit code but 2) and promptly.
  Write-Host "== SessionStart command, credentials for an unreachable worker (Git Bash, plain node)"
  $r = Install-Hooks @("-WorkerUrl", "http://127.0.0.1:9", "-Token", "ci-dummy-token-not-a-secret")
  Check ($r.Code -eq 0) "install (unreachable worker) exits 0 (got $($r.Code))"
  $env:SECOND_BRAIN_URL = "http://127.0.0.1:9"
  $env:SECOND_BRAIN_TOKEN = "ci-dummy-token-not-a-secret"
  $cmd = (Read-Settings).hooks.SessionStart[0].hooks[0].command
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  $run = Invoke-Native $gitBash @("-c", $cmd) $payload
  Write-Host ("  exit {0} in {1:N1} s; stderr: {2}" -f $run.Code, $clock.Elapsed.TotalSeconds, $run.Err.Trim())
  Check ($run.Code -ne 2 -and $run.Code -ne -1) "an unreachable worker never blocks the session (exit $($run.Code))"
  Remove-Item Env:SECOND_BRAIN_URL, Env:SECOND_BRAIN_TOKEN
}
finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $sandbox
}

# --- report ---------------------------------------------------------------------
$lines = @("### Claude Code SessionStart hook command, no credentials configured", "", "| Shell | node form | Result |", "| --- | --- | --- |")
foreach ($x in $report) { $lines += ("| {0} | {1} | {2} |" -f $x.Shell, $x.Form, $(if ($x.Ok) { "works (exit 0, no output)" } else { "FAILS: " + $x.Detail })) }
$lines | ForEach-Object { Write-Host $_ }
if ($env:GITHUB_STEP_SUMMARY) { $lines | Add-Content -Path $env:GITHUB_STEP_SUMMARY -Encoding utf8 }

foreach ($x in $report) { Check $x.Ok "SessionStart command works in $($x.Shell) ($($x.Form))" }
Check (@($report | Where-Object { $_.Shell -eq "Git Bash" }).Count -ge 1) "the Git Bash default was exercised"

if ($failures.Count -gt 0) {
  Write-Host ""
  Write-Host "$($failures.Count) check(s) failed:"
  $failures | ForEach-Object { Write-Host " - $_" }
  exit 1
}
Write-Host "Hook install smoke passed."
