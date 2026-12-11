[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Repository,
    [Parameter(Mandatory = $true)]
    [ValidateSet('src-tauri/target/debug', 'src-tauri/target-codex-review', 'tools/fono-setup/target/debug')]
    [string]$Cache
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repoRoot = (Resolve-Path -LiteralPath $Repository).Path
$cacheRoot = [IO.Path]::GetFullPath((Join-Path $repoRoot $Cache))
if (!$cacheRoot.StartsWith($repoRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Cache path is outside the repository.'
}

function Assert-PlainPath([string]$Target) {
    $current = $Target
    while ($current -ne $repoRoot) {
        if (Test-Path -LiteralPath $current) {
            $item = Get-Item -LiteralPath $current -Force
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Refusing a symlink or junction: $current"
            }
        }
        $current = [IO.Path]::GetDirectoryName($current)
        if (!$current) { throw 'Invalid cache ancestor.' }
    }
}

Assert-PlainPath $cacheRoot
if (!(Test-Path -LiteralPath $cacheRoot -PathType Container)) { throw 'Cache directory disappeared.' }
$gitRoot = (& git -C $repoRoot rev-parse --show-toplevel)
if ($LASTEXITCODE -ne 0 -or (Resolve-Path -LiteralPath $gitRoot).Path -ne $repoRoot) {
    throw 'Cleanup requires the Git repository root.'
}
$tracked = @(& git -C $repoRoot ls-files --cached -- $Cache)
if ($LASTEXITCODE -ne 0 -or $tracked.Count -gt 0) { throw 'Cache contains tracked files or Git inspection failed.' }

$cargoLocks = @('.cargo-lock', '.cargo-build-lock', '.cargo-artifact-lock')
$lockDirectories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
if ($Cache -eq 'src-tauri/target-codex-review') {
    [void]$lockDirectories.Add((Join-Path $cacheRoot 'debug'))
    [void]$lockDirectories.Add((Join-Path $cacheRoot 'release'))
} else {
    [void]$lockDirectories.Add($cacheRoot)
}
$pending = [Collections.Generic.Stack[string]]::new()
$pending.Push($cacheRoot)
while ($pending.Count -gt 0) {
    $directory = $pending.Pop()
    foreach ($entry in ([IO.DirectoryInfo]::new($directory)).GetFileSystemInfos()) {
        if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing a symlink or junction: $($entry.FullName)"
        }
        if (($entry.Attributes -band [IO.FileAttributes]::Directory) -ne 0) {
            $pending.Push($entry.FullName)
        } elseif ($entry.Name -in $cargoLocks) {
            [void]$lockDirectories.Add($directory)
        }
    }
}

$handles = [Collections.Generic.List[IO.FileStream]]::new()
$protectedLocks = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
function Remove-CacheContents([string]$Directory) {
    foreach ($entry in @(Get-ChildItem -LiteralPath $Directory -Force)) {
        if ($protectedLocks.Contains($entry.FullName)) { continue }
        if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "A symlink or junction appeared: $($entry.FullName)"
        }
        $containsLock = $false
        if ($entry.PSIsContainer) {
            foreach ($lockPath in $protectedLocks) {
                if ($lockPath.StartsWith($entry.FullName + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
                    $containsLock = $true
                    break
                }
            }
        }
        if ($containsLock) {
            Remove-CacheContents $entry.FullName
        } else {
            Remove-Item -LiteralPath $entry.FullName -Recurse -Force -ErrorAction Stop
        }
    }
}

try {
    # Cargo holds these files open during builds. FileShare.None also prevents
    # a new Cargo process from opening its profile lock during removal.
    # Acquire EVERY lock before removing anything; retain the zero-byte locks.
    foreach ($directory in $lockDirectories) {
        Assert-PlainPath $directory
        [void][IO.Directory]::CreateDirectory($directory)
        foreach ($name in $cargoLocks) {
            $lockPath = Join-Path $directory $name
            Assert-PlainPath $lockPath
            $handles.Add([IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None))
            [void]$protectedLocks.Add($lockPath)
        }
    }
    Assert-PlainPath $cacheRoot
    Remove-CacheContents $cacheRoot
} finally {
    foreach ($handle in $handles) { $handle.Dispose() }
}
