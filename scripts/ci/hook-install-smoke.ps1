<#
.SYNOPSIS
  CI smoke test for the hook installers on Windows.

.DESCRIPTION
  Runs each installer that supports SECOND_BRAIN_NODE (Claude Code, Cursor,
  Codex CLI, Devin, OpenCode) the way the desktop app does
  (powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ...)
  against a throwaway USERPROFILE, from a copy of integrations/ in a folder
  with a space in its name (the app's folder under %APPDATA% can have one too).

  Claude Code gets the full lifecycle first:

    1. settings.json is valid JSON and holds our SessionStart/SessionEnd entries
       next to whatever was already there, and no credential.
    2. A second run changes nothing (idempotent); -Uninstall removes only ours.

  Then, for every installer that writes a hook command, with the plain `node`
  form and with SECOND_BRAIN_NODE set the way the desktop app sets it (see
  below):

    3. the registered commands run in Git Bash, Windows PowerShell 5.1,
       PowerShell 7 and cmd, with no credentials configured (exit 0, no hang);
    4. the first word of the command is a probe's launcher too: a script that
       reads the JSON a host pipes in and exits with a code of its own (2, the
       one a hook may use to block) shows that stdin reaches node and the exit
       code comes back, in each shell (PowerShell's -Command turns any non-zero
       code into 1, with plain `node` too, so there it checks for non-zero);
    5. re-installing over the entries earlier releases wrote (a quoted node
       path, and for Claude Code the `& "..."` + "shell": "powershell" form)
       replaces them: one entry per hook, nothing of the old forms left, other
       tools' hooks untouched.

  The private runtime: a node.exe in a folder with a space ("Private Node"),
  and sb-node.exe, a hard link to it in %LOCALAPPDATA%\SecondBrain\bin, which
  is what installer/src-tauri/src/node_launcher.rs puts there. The installers
  are given the launcher, as the app does, so its command starts with a path
  with no quotes. (node_launcher.rs's own Windows tests cover the placement.)
  The old quoted form, a leading "C:/.../node.exe" in a folder with a space, is
  run in each shell too, without asserting anything: it shows which shells it
  breaks in.

  Nothing outside the temp folder is touched: USERPROFILE, HOME, APPDATA and
  LOCALAPPDATA all point into it. No real credential is used; the dummy URL
  and token never leave the machine. ASCII only (PowerShell 5.1 reads a script
  with no byte-order mark in the system code page).
#>
$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

$base = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$sandbox = Join-Path $base ("sb-hook-smoke-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
$userHome = Join-Path $sandbox "home"
New-Item -ItemType Directory -Force -Path $userHome | Out-Null

# Everything below that starts a process inherits this environment.
$env:USERPROFILE = $userHome
$env:HOME = $userHome
$env:APPDATA = [System.IO.Path]::GetFullPath((Join-Path $userHome "AppData/Roaming"))
$env:LOCALAPPDATA = [System.IO.Path]::GetFullPath((Join-Path $userHome "AppData/Local"))
foreach ($v in @("SECOND_BRAIN_URL", "SECOND_BRAIN_TOKEN", "SECOND_BRAIN_NODE", "CLAUDE_SETTINGS_FILE", "SECOND_BRAIN_HOOK_RECALL",
    "CURSOR_HOOKS_FILE", "CODEX_HOOKS_FILE", "DEVIN_CONFIG_FILE", "OPENCODE_CONFIG_DIR", "XDG_CONFIG_HOME")) {
  Remove-Item -ErrorAction SilentlyContinue "Env:$v"
}

$configDir = Join-Path $userHome ".config/second-brain"
$configFile = Join-Path $configDir "config.json"

$failures = New-Object System.Collections.ArrayList
$report = New-Object System.Collections.ArrayList
$informational = New-Object System.Collections.ArrayList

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
  param([string]$File, [string[]]$Arguments = @(), [string]$StdIn = "", [int]$TimeoutSec = 90, [string]$RawArguments = "")
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $File
  $psi.Arguments = if ($RawArguments) { $RawArguments } else { ($Arguments | ForEach-Object { Quote-Arg $_ }) -join " " }
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  # Raw UTF-8 bytes: the reader's text writer would put a byte-order mark first.
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($StdIn)
    $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $p.StandardInput.BaseStream.Flush()
    $p.StandardInput.Close()
  } catch {}
  if (-not $p.WaitForExit($TimeoutSec * 1000)) {
    try { $p.Kill() } catch {}
    return [pscustomobject]@{ Code = -1; Out = ""; Err = "timed out after $TimeoutSec s" }
  }
  # A hook may leave a detached worker that still holds the pipes; take what
  # has been written rather than waiting for it.
  $out = ""
  $err = ""
  if ($outTask.Wait(5000)) { $out = $outTask.Result }
  if ($errTask.Wait(5000)) { $err = $errTask.Result }
  [pscustomobject]@{ Code = $p.ExitCode; Out = $out; Err = $err }
}

function First-Line {
  param([string]$Text)
  if ($Text -and $Text.Trim()) { ($Text.Trim() -split "`r?`n")[0] } else { "" }
}

function Write-Json {
  param([string]$Path, $Object)
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
  # Windows PowerShell 5.1's `-Encoding utf8` writes a byte-order mark, as Notepad
  # does, so this is the file a Windows user's config really looks like.
  Set-Content -Path $Path -Value ($Object | ConvertTo-Json -Depth 10) -Encoding utf8
}

function Read-Json { param([string]$Path) Get-Content -Raw -Path $Path | ConvertFrom-Json }

# Every hook entry under a config: objects that carry a string `command`.
function Get-Entries {
  param($Node)
  if ($null -eq $Node -or $Node -is [string]) { return }
  if ($Node -is [System.Collections.IEnumerable]) {
    foreach ($item in $Node) { Get-Entries $item }
    return
  }
  if ($Node -is [pscustomobject]) {
    $cmd = $Node.PSObject.Properties["command"]
    if ($cmd -and $cmd.Value -is [string]) {
      $shell = $Node.PSObject.Properties["shell"]
      [pscustomobject]@{ Command = $cmd.Value; Shell = $(if ($shell) { [string]$shell.Value } else { $null }) }
      return
    }
    foreach ($prop in $Node.PSObject.Properties) { Get-Entries $prop.Value }
  }
}

# --- a copy of integrations/ where the app would put it, in a folder with a space --
$hooksRoot = Join-Path $sandbox "App Data/integrations"
New-Item -ItemType Directory -Force -Path $hooksRoot | Out-Null
Copy-Item -Recurse -Force -Path (Join-Path $repo "integrations/*") -Destination $hooksRoot

# --- the private runtime and the launcher the desktop app places ------------------
$nodeSource = (Get-Command node).Source
$runtimeDir = Join-Path $sandbox "Private Node"
New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
$realNode = Join-Path $runtimeDir "node.exe"
Copy-Item $nodeSource $realNode
$launcherDir = Join-Path $env:LOCALAPPDATA "SecondBrain/bin"
New-Item -ItemType Directory -Force -Path $launcherDir | Out-Null
$launcher = [System.IO.Path]::GetFullPath((Join-Path $launcherDir "sb-node.exe"))
try {
  New-Item -ItemType HardLink -Path $launcher -Target $realNode -ErrorAction Stop | Out-Null
  Write-Host "launcher: hard link $launcher -> $realNode"
} catch {
  Copy-Item $realNode $launcher
  Write-Host "launcher: copy $launcher"
}
$launcherWord = $launcher.Replace("\", "/")
Check (-not ($launcherWord -match "[\s`"'&()%^]")) "the launcher path has nothing in it a shell reads specially ($launcherWord)"

# --- a probe the shells run through the first word of a registered command -------
$probeDir = Join-Path $sandbox "Probe Dir"
New-Item -ItemType Directory -Force -Path $probeDir | Out-Null
$probe = (Join-Path $probeDir "probe.js").Replace("\", "/")
Set-Content -Path (Join-Path $probeDir "probe.js") -Encoding ascii -Value @'
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { data += c; });
process.stdin.on("end", () => {
  console.log("got:" + data.length + ":" + data.slice(0, 24));
  process.exit(Number(process.argv[2] || 0));
});
'@

# --- shells a host may run a hook command in ---------------------------------------
$gitBash = @("$env:ProgramFiles\Git\bin\bash.exe", "${env:ProgramFiles(x86)}\Git\bin\bash.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
$shells = New-Object System.Collections.ArrayList
if ($gitBash) { [void]$shells.Add(@{ Name = "Git Bash"; File = $gitBash; Args = @("-c") }) }
[void]$shells.Add(@{ Name = "Windows PowerShell 5.1"; File = "powershell.exe"; Args = @("-NoProfile", "-NonInteractive", "-Command") })
if (Get-Command pwsh -ErrorAction SilentlyContinue) {
  [void]$shells.Add(@{ Name = "PowerShell 7"; File = (Get-Command pwsh).Source; Args = @("-NoProfile", "-NonInteractive", "-Command") })
}
# What a Node child_process.exec does: cmd /d /s /c "<command>".
[void]$shells.Add(@{ Name = "cmd"; File = "cmd.exe"; Raw = $true })
Check ($null -ne $gitBash) "Git Bash is installed on this runner"
Check ($shells.Count -ge 4) "all four shells are available ($($shells.Count) found)"

# `powershell -Command "<command>"` ends with 1 when the last command failed, whatever
# code the native program gave (the plain `node` form does the same), so for the two
# PowerShells a non-zero exit is what carries through; the others keep the exact code.
function Exit-Propagated {
  param([string]$Shell, [int]$Code)
  if ($Shell -like "*PowerShell*") { $Code -ne 0 -and $Code -ne -1 } else { $Code -eq 2 }
}

function Run-InShell {
  param($Shell, [string]$Command, [string]$StdIn)
  if ($Shell.Raw) {
    Invoke-Native $Shell.File -RawArguments ('/d /s /c "' + $Command + '"') -StdIn $StdIn
  } else {
    Invoke-Native $Shell.File ($Shell.Args + @($Command)) $StdIn
  }
}

$payload = (@{ hook_event_name = "SessionStart"; source = "startup"; session_id = "ci-smoke"; cwd = $sandbox } | ConvertTo-Json -Compress)

# --- the installers ----------------------------------------------------------------
$foreign = "echo foreign-hook"
$tools = @(
  @{ Name = "Claude Code"; Folder = "claude-code-hooks"; File = (Join-Path $userHome ".claude/settings.json"); EnvVar = "CLAUDE_SETTINGS_FILE"
     Seed = { @{ model = "sonnet"; hooks = @{ PreToolUse = @(@{ matcher = "Bash"; hooks = @(@{ type = "command"; command = $foreign }) }) } } } },
  @{ Name = "Cursor"; Folder = "cursor-hooks"; File = (Join-Path $userHome ".cursor/hooks.json"); EnvVar = "CURSOR_HOOKS_FILE"
     Seed = { @{ version = 1; hooks = @{ beforeShellExecution = @(@{ command = $foreign }) } } } },
  @{ Name = "Codex CLI"; Folder = "codex-cli-hooks"; File = (Join-Path $userHome ".codex/hooks.json"); EnvVar = "CODEX_HOOKS_FILE"
     Seed = { @{ hooks = @{ PreToolUse = @(@{ hooks = @(@{ type = "command"; command = $foreign }) }) } } } },
  @{ Name = "Devin"; Folder = "devin-hooks"; File = (Join-Path $env:APPDATA "devin/config.json"); EnvVar = "DEVIN_CONFIG_FILE"
     Seed = { @{ hooks = @{ PostToolUse = @(@{ matcher = "exec"; hooks = @(@{ type = "command"; command = $foreign }) }) } } } }
)

function Install-Tool {
  param($Tool, [string[]]$Extra = @())
  $script = Join-Path $hooksRoot "$($Tool.Folder)/install.ps1"
  Invoke-Native "powershell.exe" (@("-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", $script) + $Extra)
}

function Install-Ok {
  param($Tool, [string]$Label, [string[]]$Extra = @())
  $r = Install-Tool $Tool $Extra
  if ($r.Code -ne 0) { Write-Host $r.Out; Write-Host $r.Err }
  Check ($r.Code -eq 0) "$($Tool.Name): install ($Label) exits 0 (got $($r.Code))"
  $r
}

$credArgs = @("-WorkerUrl", "http://127.0.0.1:9", "-Token", "ci-dummy-token-not-a-secret")

function Our-Entries {
  param($Tool)
  @(Get-Entries (Read-Json $Tool.File)) | Where-Object { $_.Command.Replace("\", "/") -like "*/$($Tool.Folder)/*" }
}

try {
  # ===== Claude Code: install, idempotence, uninstall ===================================
  $claude = $tools[0]
  Write-Host "== Claude Code: install (first run, existing settings preserved)"
  Write-Json $claude.File (& $claude.Seed)
  [void](Install-Ok $claude "first run" $credArgs)

  $raw = Get-Content -Raw -Path $claude.File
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

  Write-Host "== Claude Code: install (second run)"
  [void](Install-Ok $claude "second run")
  Check ((Get-Content -Raw -Path $claude.File) -ceq $raw) "second install leaves settings.json byte-for-byte unchanged"

  Write-Host "== Claude Code: uninstall"
  [void](Install-Ok $claude "uninstall" @("-Uninstall"))
  $after = Read-Json $claude.File
  Check ($null -eq $after.hooks.SessionStart -and $null -eq $after.hooks.SessionEnd) "uninstall removes our entries"
  Check (@($after.hooks.PreToolUse).Count -eq 1) "uninstall keeps the other tool's hook"

  # ===== every installer: legacy entries, re-install with the launcher, run the commands ===
  foreach ($tool in $tools) {
    Write-Host ""
    Write-Host "===== $($tool.Name) ====="
    Set-Item -Path "Env:$($tool.EnvVar)" -Value $tool.File
    if (Test-Path $tool.File) { Remove-Item -Force $tool.File }
    Write-Json $tool.File (& $tool.Seed)

    # What earlier releases wrote with the desktop app's private node: the runtime's
    # own path, quoted, and the desktop app's node is in a folder with a space.
    Write-Host "== $($tool.Name): the entries an earlier release wrote (quoted node path)"
    $env:SECOND_BRAIN_NODE = $realNode
    [void](Install-Ok $tool "quoted private node" $credArgs)
    $legacy = @(Our-Entries $tool)
    Check ($legacy.Count -ge 2) "$($tool.Name): the quoted form registered $($legacy.Count) commands"
    Check (@($legacy | Where-Object { -not $_.Command.StartsWith('"') }).Count -eq 0) "$($tool.Name): a node path with a space stays quoted (the installers do not guess a launcher)"
    $expectedCount = $legacy.Count

    if ($tool.Name -eq "Claude Code") {
      # The form PR #440 wrote: `& "..." "..."` with "shell": "powershell".
      $settings = Read-Json $tool.File
      foreach ($ev in @("SessionStart", "SessionEnd")) {
        foreach ($group in @($settings.hooks.$ev)) {
          foreach ($h in @($group.hooks)) {
            $h.command = "& " + $h.command
            $h | Add-Member -NotePropertyName shell -NotePropertyValue "powershell" -Force
          }
        }
      }
      Write-Json $tool.File $settings
      Check (@(Our-Entries $tool | Where-Object { $_.Shell -eq "powershell" -and $_.Command.StartsWith("& ") }).Count -eq $expectedCount) "Claude Code: seeded the '& ... + shell: powershell' entries"
    }

    # --- the launcher form, installed over those ---
    Write-Host "== $($tool.Name): re-install with the launcher over the old entries"
    $env:SECOND_BRAIN_NODE = $launcher
    [void](Install-Ok $tool "launcher over old entries" $credArgs)
    $entries = @(Our-Entries $tool)
    Check ($entries.Count -eq $expectedCount) "$($tool.Name): one entry per hook after re-install ($($entries.Count) of $expectedCount), the old ones are gone"
    Check (@($entries | Where-Object { $_.Command.StartsWith($launcherWord + " ") }).Count -eq $entries.Count) "$($tool.Name): every command starts with the launcher path, unquoted"
    Check (@($entries | Where-Object { $_.Command.StartsWith('"') -or $_.Command.StartsWith("& ") -or $_.Shell }).Count -eq 0) "$($tool.Name): no quoted first word, no '&', no shell field left"
    Check (@(Get-Entries (Read-Json $tool.File) | Where-Object { $_.Command -eq $foreign }).Count -eq 1) "$($tool.Name): the other tool's hook is untouched"
    $afterRaw = Get-Content -Raw -Path $tool.File
    [void](Install-Ok $tool "launcher, second run")
    Check ((Get-Content -Raw -Path $tool.File) -ceq $afterRaw) "$($tool.Name): installing again with the launcher changes nothing"

    # --- run what was registered, in every shell, for both node forms ---
    $forms = @(
      @{ Label = "private node (sb-node.exe launcher)"; Node = $launcher; Word = $launcherWord },
      @{ Label = "plain node"; Node = $null; Word = "node" }
    )
    foreach ($form in $forms) {
      if ($form.Node) { $env:SECOND_BRAIN_NODE = $form.Node } else { Remove-Item -ErrorAction SilentlyContinue "Env:SECOND_BRAIN_NODE" }
      Write-Host "== $($tool.Name): registered commands, $($form.Label)"
      [void](Install-Ok $tool $form.Label $credArgs)
      $entries = @(Our-Entries $tool)
      Check ($entries.Count -eq $expectedCount) "$($tool.Name) / $($form.Label): $($entries.Count) commands registered"
      Check (@($entries | Where-Object { $_.Command.StartsWith($form.Word + " ") -and -not $_.Shell }).Count -eq $entries.Count) "$($tool.Name) / $($form.Label): every command starts with '$($form.Word)' and names no shell"
      Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $configDir   # no credentials anywhere
      $entries | Select-Object -First 1 | ForEach-Object { Write-Host "  command: $($_.Command)" }

      foreach ($sh in $shells) {
        # 3. each registered command, no credentials: exit 0
        $bad = @()
        foreach ($e in $entries) {
          $run = Run-InShell $sh $e.Command $payload
          if ($run.Code -ne 0) { $bad += ("exit {0}: {1}" -f $run.Code, (First-Line $run.Err)) }
        }
        $ok = ($bad.Count -eq 0)
        $detail = if ($ok) { "$($entries.Count) commands exit 0" } else { $bad[0] }
        Write-Host ("  {0} / {1}: {2}" -f $sh.Name, $form.Label, $detail)
        [void]$report.Add([pscustomobject]@{ Tool = $tool.Name; Shell = $sh.Name; Form = $form.Label; What = "registered commands"; Ok = $ok; Detail = $detail })

        # 4. stdin and exit code through the first word of the command
        $probeRun = Run-InShell $sh ("{0} `"{1}`" 2" -f $form.Word, $probe) $payload
        $ok = (Exit-Propagated $sh.Name $probeRun.Code) -and ($probeRun.Out -like "*got:123:*ci-smoke*")
        $detail = "exit {0}; {1}{2}" -f $probeRun.Code, (First-Line $probeRun.Out), $(if ($probeRun.Err.Trim()) { " | stderr: " + (First-Line $probeRun.Err) } else { "" })
        Write-Host ("  {0} / {1}: stdin + exit 2 -> {2}" -f $sh.Name, $form.Label, $detail)
        [void]$report.Add([pscustomobject]@{ Tool = $tool.Name; Shell = $sh.Name; Form = $form.Label; What = "stdin and exit code 2"; Ok = $ok; Detail = $detail })
      }
    }
    Remove-Item -ErrorAction SilentlyContinue "Env:SECOND_BRAIN_NODE"

    Write-Host "== $($tool.Name): uninstall"
    [void](Install-Ok $tool "uninstall" @("-Uninstall"))
    Check (@(Our-Entries $tool).Count -eq 0) "$($tool.Name): uninstall removes our entries"
    Check (@(Get-Entries (Read-Json $tool.File) | Where-Object { $_.Command -eq $foreign }).Count -eq 1) "$($tool.Name): uninstall keeps the other tool's hook"
    Remove-Item -ErrorAction SilentlyContinue "Env:$($tool.EnvVar)"
  }

  # ===== OpenCode: no shell command, the plugin spawns the node it is told ================
  Write-Host ""
  Write-Host "===== OpenCode ====="
  $opencodeDir = Join-Path $sandbox "opencode"
  $env:OPENCODE_CONFIG_DIR = $opencodeDir
  $env:SECOND_BRAIN_NODE = $launcher
  $opencode = @{ Name = "OpenCode"; Folder = "opencode-plugin" }
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $configDir
  [void](Install-Ok $opencode "launcher" $credArgs)
  $recorded = $null
  $recordFile = Join-Path $opencodeDir "second-brain.json"
  if (Test-Path $recordFile) { $recorded = (Read-Json $recordFile).node }
  Check ($recorded -eq $launcher) "OpenCode: the plugin's settings name the launcher ($recorded)"
  if ($recorded) {
    # OpenCode starts the bridge scripts with that path directly, no shell.
    $run = Invoke-Native $recorded @($probe, "2") $payload
    $ok = ($run.Code -eq 2 -and $run.Out -like "*got:123:*ci-smoke*")
    $detail = "exit {0}; {1}" -f $run.Code, (First-Line $run.Out)
    Write-Host "  spawned directly: $detail"
    [void]$report.Add([pscustomobject]@{ Tool = "OpenCode"; Shell = "no shell (spawn)"; Form = "private node (sb-node.exe launcher)"; What = "stdin and exit code 2"; Ok = $ok; Detail = $detail })
  }
  [void](Install-Ok $opencode "uninstall" @("-Uninstall"))
  Remove-Item -ErrorAction SilentlyContinue "Env:SECOND_BRAIN_NODE", "Env:OPENCODE_CONFIG_DIR"

  # ===== informational: the old quoted form, as a leading word, in each shell ==============
  Write-Host ""
  Write-Host "== the old form, a quoted node path first (not asserted)"
  $oldWord = '"' + $realNode.Replace("\", "/") + '"'
  foreach ($sh in $shells) {
    $run = Run-InShell $sh ("{0} `"{1}`" 2" -f $oldWord, $probe) $payload
    $works = ((Exit-Propagated $sh.Name $run.Code) -and $run.Out -like "*got:*")
    $detail = "exit {0}; {1}{2}" -f $run.Code, (First-Line $run.Out), $(if ($run.Err.Trim()) { " | stderr: " + (First-Line $run.Err) } else { "" })
    Write-Host ("  {0}: {1}{2}" -f $sh.Name, $(if ($works) { "works" } else { "FAILS" }), " ($detail)")
    [void]$informational.Add([pscustomobject]@{ Shell = $sh.Name; Works = $works; Detail = $detail })
  }

  # With a credential for a port nothing listens on, the hook must fail without
  # blocking (any exit code but 2) and promptly.
  Write-Host "== Claude Code SessionStart, credentials for an unreachable worker (Git Bash, launcher)"
  $env:CLAUDE_SETTINGS_FILE = $claude.File
  $env:SECOND_BRAIN_NODE = $launcher
  [void](Install-Ok $claude "unreachable worker" $credArgs)
  $env:SECOND_BRAIN_URL = "http://127.0.0.1:9"
  $env:SECOND_BRAIN_TOKEN = "ci-dummy-token-not-a-secret"
  $cmd = (Read-Json $claude.File).hooks.SessionStart[0].hooks[0].command
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  $run = Invoke-Native $gitBash @("-c", $cmd) $payload
  Write-Host ("  exit {0} in {1:N1} s; stderr: {2}" -f $run.Code, $clock.Elapsed.TotalSeconds, $run.Err.Trim())
  Check ($run.Code -ne 2 -and $run.Code -ne -1) "an unreachable worker never blocks the session (exit $($run.Code))"
  Remove-Item Env:SECOND_BRAIN_URL, Env:SECOND_BRAIN_TOKEN, Env:SECOND_BRAIN_NODE, Env:CLAUDE_SETTINGS_FILE
}
finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $sandbox
}

# --- report ---------------------------------------------------------------------
$lines = @("### Hook commands in each shell (no credentials configured)", "", "| Tool | node form | Shell | Check | Result |", "| --- | --- | --- | --- | --- |")
foreach ($x in $report) {
  $lines += ("| {0} | {1} | {2} | {3} | {4} |" -f $x.Tool, $x.Form, $x.Shell, $x.What, $(if ($x.Ok) { "works" } else { "FAILS: " + $x.Detail }))
}
$lines += ""
$lines += "### The old form (quoted node path first), not asserted"
$lines += ""
$lines += "| Shell | Result |"
$lines += "| --- | --- |"
foreach ($x in $informational) { $lines += ("| {0} | {1} |" -f $x.Shell, $(if ($x.Works) { "works" } else { "fails: " + $x.Detail })) }
$lines | ForEach-Object { Write-Host $_ }
if ($env:GITHUB_STEP_SUMMARY) { $lines | Add-Content -Path $env:GITHUB_STEP_SUMMARY -Encoding utf8 }

foreach ($x in $report) { Check $x.Ok "$($x.Tool) / $($x.Form) / $($x.Shell): $($x.What)" }
Check (@($report | Where-Object { $_.Shell -eq "Git Bash" }).Count -ge 1) "the Git Bash default was exercised"
Check (@($report | Where-Object { $_.Shell -eq "cmd" }).Count -ge 1) "cmd was exercised"

if ($failures.Count -gt 0) {
  Write-Host ""
  Write-Host "$($failures.Count) check(s) failed:"
  $failures | ForEach-Object { Write-Host " - $_" }
  exit 1
}
Write-Host "Hook install smoke passed."
