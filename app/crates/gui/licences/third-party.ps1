# Writes THIRD-PARTY.md, the page Licences of the app, from about.toml, about.hbs and the licences of Slint and of the
# font.
#   licences\third-party.ps1 [-Check]     -Check fails when the file in the repo is out of date.
# Needs: cargo install cargo-about --locked --version 0.9.3 --features cli
param([switch]$Check)
$ErrorActionPreference = 'Stop'
$gui = Split-Path $PSScriptRoot
$app = Split-Path (Split-Path $gui)
$out = Join-Path $PSScriptRoot 'THIRD-PARTY.md'
$tmp = [IO.Path]::GetTempFileName()
Push-Location $app
try {
    # --frozen: the texts come from the crates, never from a web service, so every machine writes the same file.
    cargo fetch --locked
    if ($LASTEXITCODE -ne 0) { throw "cargo fetch failed with exit code $LASTEXITCODE" }
    cargo about generate --frozen --fail --workspace -m Cargo.toml -c "$PSScriptRoot/about.toml" -o $tmp "$PSScriptRoot/about.hbs"
    if ($LASTEXITCODE -ne 0) { throw "cargo about failed with exit code $LASTEXITCODE" }
    # cargo-about finds no licence file for the licence of Slint we take: it comes from the crate.
    $meta = cargo metadata --frozen --format-version 1 --filter-platform x86_64-pc-windows-msvc | ConvertFrom-Json
    $slint = Split-Path ($meta.packages | Where-Object { $_.name -eq 'slint' }).manifest_path
    $text = [IO.File]::ReadAllText($tmp)
    foreach ($part in @(
            @('Slint', (Join-Path $slint 'LICENSES/LicenseRef-Slint-Royalty-free-2.0.md')),
            @('Hanken Grotesk', (Join-Path $gui 'kit/fonts/OFL.txt')))) {
        $licence = [IO.File]::ReadAllText($part[1]).TrimEnd()
        $text += "## $($part[0])`n`n" + '```text' + "`n" + $licence + "`n" + '```' + "`n`n"
    }
    $text = $text.TrimEnd() + "`n"
    $text = $text.Replace("`r`n", "`n")
    if (-not $Check) {
        [IO.File]::WriteAllText($out, $text)
    } elseif (-not (Test-Path $out) -or [IO.File]::ReadAllText($out).Replace("`r`n", "`n") -cne $text) {
        throw 'THIRD-PARTY.md is out of date: run licences/third-party.ps1'
    }
} finally {
    Pop-Location
    Remove-Item $tmp
}