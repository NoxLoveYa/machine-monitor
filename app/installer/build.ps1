# Makes the release exe, the folder the setup installs (output\stage) and the per-user setup (Inno Setup 6).
#   installer\build.ps1 [-OutDir <dir>] [-NoBuild] [-StageOnly] [-Iscc <ISCC.exe>]
# -NoBuild takes the release exe that is there. The version is the workspace version in Cargo.toml.
# Returns an object with Version, Stage and Setup (the installer's path).
param(
    [string]$OutDir = (Join-Path $PSScriptRoot 'output'),
    [switch]$NoBuild,
    [switch]$StageOnly,
    [string]$Iscc
)
$ErrorActionPreference = 'Stop'
$app = Split-Path $PSScriptRoot
$repo = Split-Path $app

$toml = Get-Content (Join-Path $app 'Cargo.toml') -Raw
if ($toml -notmatch '(?ms)^\[workspace\.package\].*?^version\s*=\s*"([^"]+)"') { throw 'no workspace version in Cargo.toml' }
$version = $Matches[1]

# A native command's stderr must not throw before the exit code is checked.
$ErrorActionPreference = 'Continue'
if (-not $NoBuild) {
    cargo build --release --locked --manifest-path (Join-Path $app 'Cargo.toml')
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
}
$meta = cargo metadata --no-deps --format-version 1 --manifest-path (Join-Path $app 'Cargo.toml') | ConvertFrom-Json
$ErrorActionPreference = 'Stop'
$exe = Join-Path $meta.target_directory 'release\machine-monitor.exe'
if (-not (Test-Path $exe)) { throw "no exe at ${exe}: run without -NoBuild" }

New-Item -ItemType Directory -Force $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
$stage = Join-Path $OutDir 'stage'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
$engine = Join-Path $stage 'engine'
New-Item -ItemType Directory -Force $engine | Out-Null

Copy-Item $exe $stage
Copy-Item (Join-Path $repo 'LICENSE') (Join-Path $stage 'LICENSE.txt')
Copy-Item (Join-Path $app 'crates\gui\kit\fonts\OFL.txt') (Join-Path $stage 'LICENSE-HankenGrotesk-OFL.txt')
$thirdParty = Join-Path $app 'crates\gui\licences\THIRD-PARTY.md'
if (Test-Path $thirdParty) { Copy-Item $thirdParty (Join-Path $stage 'THIRD-PARTY.txt') }
else { Write-Warning "no ${thirdParty}: the setup has no third-party licences" }

# The engine: bin, src and collectors, and of the page only what they import, found by following the imports.
$files = [Collections.Generic.Queue[string]]::new()
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($dir in 'bin', 'src', 'collectors') {
    Get-ChildItem (Join-Path $repo $dir) -Recurse -File -Filter *.mjs | ForEach-Object {
        [void]$seen.Add($_.FullName); $files.Enqueue($_.FullName)
    }
}
$import = '(?m)^\s*(?:import|export)\b[^''"]*?[''"](\.{1,2}/[^''"]+)[''"]|\bimport\(\s*[''"](\.{1,2}/[^''"]+)[''"]'
while ($files.Count) {
    $file = $files.Dequeue()
    foreach ($m in [regex]::Matches([IO.File]::ReadAllText($file), $import)) {
        $name = $m.Groups[1].Value + $m.Groups[2].Value
        $next = [IO.Path]::GetFullPath((Join-Path (Split-Path $file) $name))
        if ($seen.Add($next)) {
            if (-not (Test-Path $next -PathType Leaf)) { throw "${file} imports ${name}, which is not there" }
            $files.Enqueue($next)
        }
    }
}
# The engine reads its version from package.json, and Node needs its "type".
[void]$seen.Add((Join-Path $repo 'package.json'))
foreach ($file in $seen) {
    $to = Join-Path $engine $file.Substring($repo.Length + 1)
    New-Item -ItemType Directory -Force (Split-Path $to) | Out-Null
    Copy-Item $file $to
}

$result = [pscustomobject]@{ Version = $version; Stage = $stage; Setup = $null }
if ($StageOnly) { return $result }

if (-not $Iscc) {
    $Iscc = (Get-Command iscc -ErrorAction SilentlyContinue).Source
}
if (-not $Iscc) {
    $Iscc = @(${env:ProgramFiles(x86)}, (Join-Path $env:LOCALAPPDATA 'Programs')) |
        ForEach-Object { Join-Path $_ 'Inno Setup 6\ISCC.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $Iscc -or -not (Test-Path $Iscc)) { throw "Inno Setup 6 is not installed: only the files were staged, in ${stage}" }

$ErrorActionPreference = 'Continue'
$log = & $Iscc "/DAppVersion=$version" "/DStage=$stage" "/O$OutDir" (Join-Path $PSScriptRoot 'machine-monitor.iss') 2>&1 | ForEach-Object { "$_" }
$exit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
$log | Write-Host
if ($exit -ne 0) { throw "iscc failed with exit code $exit" }
if ($log -match '^\s*Warning:') { throw 'iscc reported warnings' }

$result.Setup = (Resolve-Path (Join-Path $OutDir "machine-monitor-$version-windows-x64-setup.exe")).Path
$result
