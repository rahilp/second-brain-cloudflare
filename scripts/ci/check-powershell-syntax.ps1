<#
.SYNOPSIS
  Parses every .ps1 under integrations/ and scripts/ with the PowerShell this
  script runs in, and fails on any parse error.

.DESCRIPTION
  CI runs it twice, once under Windows PowerShell 5.1 (powershell.exe, what the
  desktop app starts on Windows) and once under PowerShell 7 (pwsh). It only
  parses; nothing in the scripts is run. ASCII only: 5.1 reads a script with no
  byte-order mark in the system code page.
#>
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Write-Host ("PowerShell {0} ({1})" -f $PSVersionTable.PSVersion, $PSVersionTable.PSEdition)

$files = @()
foreach ($dir in @("integrations", "scripts")) {
  $files += Get-ChildItem -Path (Join-Path $root $dir) -Recurse -Filter *.ps1 -File |
    Where-Object { $_.FullName -notmatch "[\\/](node_modules|target|\.git)[\\/]" }
}
if ($files.Count -lt 8) { throw "Expected at least 8 .ps1 files, found $($files.Count)." }

$failed = 0
foreach ($f in $files) {
  $tokens = $null
  $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$errors)
  $rel = $f.FullName.Substring($root.Length + 1)
  if ($errors -and $errors.Count -gt 0) {
    $failed++
    foreach ($e in $errors) {
      Write-Host ("FAIL {0}:{1}:{2}: {3}" -f $rel, $e.Extent.StartLineNumber, $e.Extent.StartColumnNumber, $e.Message)
    }
  } else {
    Write-Host "ok   $rel"
  }
}
if ($failed -gt 0) { Write-Host "$failed script(s) do not parse."; exit 1 }
Write-Host "$($files.Count) scripts parse."
