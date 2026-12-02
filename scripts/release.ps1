<#
.SYNOPSIS
Publishes the version in src-tauri\Cargo.toml as a GitHub release: builds, signs, tags, uploads.

.DESCRIPTION
Run it from an up-to-date main. It builds the installer with cargo tauri build, signs it with the
release key, tags v<version>, and creates the release with Corelume_<version>_x64-setup.exe and
its .sig (Corelume looks for exactly these), plus the PawnIO source archives. Then it keeps the
released commit as the branch release/<version>.

.EXAMPLE
.\scripts\release.ps1 -Pfx D:\keys\release.pfx -Notes D:\notes\corelume-1.0.5.md
#>
param(
    [Parameter(Mandatory = $true)] [string]$Pfx,
    # The release notes, in Markdown, outside the repository: main must stay clean.
    [Parameter(Mandatory = $true)] [string]$Notes,
    # Asked for when not given.
    [Security.SecureString]$Password,
    # Builds and signs, without the checks on main and without publishing.
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$Pfx = (Resolve-Path $Pfx).Path
$Notes = (Resolve-Path $Notes).Path
Set-Location (Split-Path $PSScriptRoot -Parent)

function Invoke-Step([string]$Name, [scriptblock]$Command) {
    # Tools write their progress to stderr: only their exit code tells a failure. A blank stderr
    # line would print as the name of its exception type, so print the message itself.
    $ErrorActionPreference = 'Continue'
    & $Command 2>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" } }
    if ($LASTEXITCODE -ne 0) { throw "$Name failed." }
}

# The version is in three files, and the README names the installer.
$version = ([regex]::Match((Get-Content src-tauri\Cargo.toml -Raw), '(?m)^version = "([^"]+)"')).Groups[1].Value
$tauri = (Get-Content src-tauri\tauri.conf.json -Raw | ConvertFrom-Json).version
$lock = ([regex]::Match((Get-Content src-tauri\Cargo.lock -Raw), '(?m)^name = "corelume"\r?\nversion = "([^"]+)"')).Groups[1].Value
if ($tauri -ne $version -or $lock -ne $version) {
    throw "Versions differ: Cargo.toml $version, tauri.conf.json $tauri, Cargo.lock $lock."
}
$setup = "Corelume_${version}_x64-setup.exe"
if (-not (Select-String -Path README.md -SimpleMatch $setup -Quiet)) { throw "README.md does not name $setup yet." }
$tag = "v$version"

if (-not $DryRun) {
    if ((git branch --show-current) -ne 'main') { throw 'Release from main.' }
    if (git status --porcelain) { throw 'Commit or stash your changes first.' }
    Invoke-Step 'git fetch' { git fetch --quiet origin }
    $head = git rev-parse HEAD
    if ($head -ne (git rev-parse origin/main)) { throw 'main is not the same as on GitHub: pull or push first.' }
    if (git ls-remote --tags origin $tag) { throw "$tag is already published." }
}

Push-Location src-tauri
try { Invoke-Step 'The build' { cargo tauri build } } finally { Pop-Location }
$installer = "src-tauri\target\release\bundle\nsis\$setup"
& "$PSScriptRoot\sign-release.ps1" -Installer $installer -Pfx $Pfx -Password $Password

# The installer ships PawnIO (GPL), so each release carries its source code.
# shortcut: the archives are those of the latest release; when vendor\pawnio changes, attach its new sources by hand.
$sources = Join-Path ([IO.Path]::GetTempPath()) "corelume-sources-$version"
Invoke-Step 'The PawnIO sources' { gh release download --pattern '*-source.zip' --dir $sources --clobber }
$zips = @(Get-ChildItem $sources -Filter '*-source.zip' | ForEach-Object { $_.FullName })
if ($zips.Count -ne 3) { throw "Expected the 3 PawnIO source archives of the latest release, found $($zips.Count)." }

if ($DryRun) {
    "Dry run: $installer, its signature and $($zips.Count) source archives are ready; nothing was published."
    return
}
Invoke-Step 'The tag' { git tag -a $tag -m "Corelume $version" }
Invoke-Step 'Pushing the tag' { git push origin $tag }
# The notes go through a file: PowerShell 5.1 drops the quotes inside an argument.
Invoke-Step 'The release' {
    gh release create $tag $installer "$installer.sig" @zips --verify-tag --title "Corelume $version" --notes-file $Notes
}
Invoke-Step 'The release branch' { git push origin "${head}:refs/heads/release/$version" }
"Published $tag, and the branch release/$version."
