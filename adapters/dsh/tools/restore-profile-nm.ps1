# Profile node_modules tool: restore what pnpm pruned, or snapshot/check it.
# ASCII only on purpose: Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI,
# so non-ASCII text here would be mangled. Keep this file plain ASCII.
#
# Why this exists (2026-11-19): `plugin_manager install_bundle` runs `pnpm install`
# in the profile. pnpm moves every directory in node_modules that its lockfile
# does not record into node_modules/.ignored/. On this profile that was 100
# packages, including the whole @deepseek-ai/ subtree (schemastery, cosmokit,
# dsh-brand, dsh-tool-subagent, dsh-subagent-claude-code). Client-side plugin
# modules failed to resolve them, so the plugin panel and the memory-loom
# entries disappeared. Moving them back restores the previous state; the
# renderer needs a window reload afterward because it will not retry a module
# it already failed to load.
#
# Usage:
#   restore-profile-nm.cmd              restore node_modules/.ignored back
#   restore-profile-nm.cmd -DryRun      list what would move, change nothing
#   restore-profile-nm.cmd -Snapshot    record the current node_modules listing
#   restore-profile-nm.cmd -Check       compare now against the latest snapshot
#
# Moves directories only; never rewrites file contents. Existing targets are
# skipped and reported, never overwritten.

param(
    [switch]$DryRun,
    [switch]$Snapshot,
    [switch]$Check
)

$ErrorActionPreference = 'Stop'

$profileDir = $env:DSH_PROFILE_DIR
if (-not $profileDir) { throw 'DSH_PROFILE_DIR is not set; run this from a DSH profile shell' }
$nm = Join-Path $profileDir 'node_modules'
if (-not (Test-Path $nm)) { throw "node_modules not found: $nm" }
$ignored = Join-Path $nm '.ignored'
$snapDir = Join-Path $profileDir '.plugin-manager\nm-snapshots'
if (-not (Test-Path $snapDir)) { New-Item -ItemType Directory -Force -Path $snapDir | Out-Null }

function Get-Entries {
    # Flatten node_modules into 'name' and '@scope/name' strings, skipping pnpm internals.
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($entry in Get-ChildItem $nm -Force) {
        if ($entry.Name -in @('.bin', '.pnpm', '.ignored', '.modules.yaml')) { continue }
        if ($entry.Name.StartsWith('@')) {
            foreach ($pkg in Get-ChildItem $entry.FullName -Force -ErrorAction SilentlyContinue) {
                $out.Add($entry.Name + '/' + $pkg.Name)
            }
        } else {
            $out.Add($entry.Name)
        }
    }
    $out | Sort-Object
}

if ($Snapshot) {
    $file = Join-Path $snapDir ('nm-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.txt')
    Get-Entries | Set-Content -Path $file -Encoding ASCII
    "snapshot written: $file"
    "entries: $((Get-Content $file).Count)"
    return
}

if ($Check) {
    $latest = Get-ChildItem $snapDir -Filter 'nm-*.txt' -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $latest) { throw "no snapshot in $snapDir; run with -Snapshot first" }
    $was = Get-Content $latest.FullName
    $now = Get-Entries
    $missing = $was | Where-Object { $now -notcontains $_ }
    $added = $now | Where-Object { $was -notcontains $_ }
    "snapshot : $($latest.Name)  ($($was.Count) entries)"
    "now      : $($now.Count) entries"
    "missing  : $($missing.Count)"
    $missing | ForEach-Object { "  - $_" }
    "added    : $($added.Count)"
    $added | ForEach-Object { "  + $_" }
    if ($missing.Count -gt 0) { exit 2 } else { exit 0 }
}

if (-not (Test-Path $ignored)) {
    "nothing to restore: $ignored does not exist"
    exit 0
}

$moved = 0
$skipped = New-Object System.Collections.Generic.List[string]

function Move-Back([string]$source, [string]$target) {
    if (-not (Test-Path $source)) { return }
    if (Test-Path $target) { $script:skipped.Add($target); return }
    if ($DryRun) { "would move: $target"; $script:moved++; return }
    $parent = Split-Path -Parent $target
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Move-Item -Force $source $target
    $script:moved++
}

$started = Get-Date
foreach ($entry in Get-ChildItem $ignored -Force) {
    if ($entry.Name.StartsWith('@')) {
        foreach ($pkg in Get-ChildItem $entry.FullName -Force) {
            Move-Back $pkg.FullName (Join-Path $nm ($entry.Name + '\' + $pkg.Name))
        }
        if (-not $DryRun -and -not (Get-ChildItem $entry.FullName -Force -ErrorAction SilentlyContinue)) {
            Remove-Item -Force $entry.FullName
        }
    } else {
        Move-Back $entry.FullName (Join-Path $nm $entry.Name)
    }
}
$elapsed = ((Get-Date) - $started).TotalMilliseconds

if ($DryRun) {
    "dry run: $moved package(s) would move; skipped $($skipped.Count)"
} else {
    "restored: $moved package(s) in $([int]$elapsed) ms; skipped $($skipped.Count)"
}
$skipped | ForEach-Object { "  skipped (target exists): $_" }
"-"
"next: reload the DSH window (Ctrl+R) or restart; a failed client module is not retried until then"
