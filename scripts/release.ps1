<#
.SYNOPSIS
Publishes the version in Cargo.toml as a GitHub release: builds, checks, signs, tags, uploads.

.DESCRIPTION
The same steps for each of the owner's Windows tools (ShojiScreens, Corelume, deskfolds): only
the "This tool" part differs. Run it from an up-to-date main.
1. It checks that main is clean and the same as on GitHub, and that the version is new there.
2. It builds the release without the paths of this PC, and checks that the exe holds none.
3. It builds the installer and signs it with the release key (scripts\sign-release.ps1).
4. On GitHub, it creates the annotated tag v<version> on that commit, publishes the release with
   the installer and its .sig (the app looks for exactly these), and creates the branch
   release/<version>. Nothing is pushed from here: the commit passed the pre-push checks on its
   way to main.

.EXAMPLE
.\scripts\release.ps1 -Pfx D:\keys\release.pfx -Notes D:\notes\corelume-1.0.6.md
#>
param(
    [Parameter(Mandatory = $true)] [string]$Pfx,
    # The release notes, in Markdown, outside the repository: main must stay clean.
    [Parameter(Mandatory = $true)] [string]$Notes,
    # Asked for when not given.
    [Security.SecureString]$Password,
    # Builds, checks and signs, without the checks on main and without publishing.
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$Pfx = (Resolve-Path $Pfx).Path
$Notes = (Resolve-Path $Notes).Path
$repo = Split-Path $PSScriptRoot -Parent
Set-Location $repo

function Invoke-Step([string]$Name, [scriptblock]$Command) {
    # Tools write their progress to stderr: only their exit code tells a failure. A blank stderr
    # line would print as the name of its exception type, so print the message itself.
    $ErrorActionPreference = 'Continue'
    & $Command 2>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" } }
    if ($LASTEXITCODE -ne 0) { throw "$Name failed." }
}

# --- This tool -----------------------------------------------------------------------------------
$name = 'corelume'
# The version is in three files, and the README names the installer.
$version = ([regex]::Match((Get-Content src-tauri\Cargo.toml -Raw), '(?m)^version = "([^"]+)"')).Groups[1].Value
$tauri = (Get-Content src-tauri\tauri.conf.json -Raw | ConvertFrom-Json).version
$lock = ([regex]::Match((Get-Content src-tauri\Cargo.lock -Raw), '(?m)^name = "corelume"\r?\nversion = "([^"]+)"')).Groups[1].Value
if ($tauri -ne $version -or $lock -ne $version) {
    throw "Versions differ: Cargo.toml $version, tauri.conf.json $tauri, Cargo.lock $lock."
}
$setup = "Corelume_${version}_x64-setup.exe"
if (-not (Select-String -Path README.md -SimpleMatch $setup -Quiet)) { throw "README.md does not name $setup yet." }
$title = "Corelume $version"
$exe = 'src-tauri\target\release\corelume.exe'
$installer = "src-tauri\target\release\bundle\nsis\$setup"

# cargo tauri build makes the exe and its installer at once.
function Build-Exe {
    Push-Location src-tauri
    try { Invoke-Step 'The build' { cargo tauri build } } finally { Pop-Location }
}
function Build-Installer { }

# What else the exe must be: nothing more for Corelume.
function Test-ToolExe([byte[]]$b) { }

# Files the release carries besides the installer and its signature: the source code of PawnIO
# (GPL), which the installer ships.
# shortcut: the archives are those of the latest release; when vendor\pawnio changes, attach its new sources by hand.
function Get-Assets {
    $sources = Join-Path ([IO.Path]::GetTempPath()) "corelume-sources-$version"
    Invoke-Step 'The PawnIO sources' { gh release download --pattern '*-source.zip' --dir $sources --clobber } | Out-Host
    $zips = @(Get-ChildItem $sources -Filter '*-source.zip' | ForEach-Object { $_.FullName })
    if ($zips.Count -ne 3) { throw "Expected the 3 PawnIO source archives of the latest release, found $($zips.Count)." }
    $zips
}
# -------------------------------------------------------------------------------------------------

$tag = "v$version"
if (-not $DryRun) {
    if ((git branch --show-current) -ne 'main') { throw 'Release from main.' }
    if (git status --porcelain) { throw 'Commit or stash your changes first.' }
    Invoke-Step 'git fetch' { git fetch --quiet origin }
    $head = git rev-parse HEAD
    if ($head -ne (git rev-parse origin/main)) { throw 'main is not the same as on GitHub: pull or push first.' }
    if (git ls-remote --tags origin "refs/tags/$tag") { throw "$tag is already published." }
    if (git ls-remote --heads origin "refs/heads/release/$version") { throw "The branch release/$version already exists." }
}

# This PC's paths stay out of the exe: Cargo's folder and the repository become short names.
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { "$env:USERPROFILE\.cargo" }
# shortcut: this variable splits on spaces, so a path with a space is refused; use CARGO_ENCODED_RUSTFLAGS if one ever has one.
if ("$cargoHome$repo".Contains(' ')) { throw "Paths with spaces are not supported: $cargoHome, $repo." }
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS = "--remap-path-prefix=$cargoHome=cargo --remap-path-prefix=$repo=$name"

# The exe must hold no path or name of this PC. Its text is read both as ASCII and as UTF-16, the
# two forms paths are kept in.
function Test-Exe([string]$Path) {
    $b = [IO.File]::ReadAllBytes((Resolve-Path $Path).Path)
    $texts = @([Text.Encoding]::ASCII.GetString($b), [Text.Encoding]::Unicode.GetString($b), [Text.Encoding]::Unicode.GetString($b, 1, $b.Length - 1)) |
        ForEach-Object { $_.ToLowerInvariant() }
    $machine = @(':\users\', $repo, $cargoHome, $env:COMPUTERNAME) | Where-Object { $_ } | ForEach-Object { $_.ToLowerInvariant() }
    $problems = @(foreach ($m in $machine) { if ($texts | Where-Object { $_.Contains($m) }) { "it contains '$m', a path or name of this PC" } })
    $problems += @(Test-ToolExe $b)
    if ($problems) { throw ("$Path`: " + ($problems -join '; ') + '.') }
    "$Path`: $($b.Length) bytes, no path or name of this PC."
}

Build-Exe
Test-Exe $exe
Build-Installer
& "$PSScriptRoot\sign-release.ps1" -Installer $installer -Pfx $Pfx -Password $Password
$files = @($installer, "$installer.sig") + @(Get-Assets)

if ($DryRun) {
    "Dry run: $($files -join ', ') are ready; nothing was published."
    return
}
# On GitHub, on the commit that passed the checks. The tagger is the git identity of this
# repository, so that GitHub does not put another address of the account in a public tag.
$tagger = @('-f', "tagger[name]=$(git config user.name)", '-f', "tagger[email]=$(git config user.email)")
$tagObject = gh api 'repos/{owner}/{repo}/git/tags' -f "tag=$tag" -f "message=$title" -f "object=$head" -f type=commit @tagger --jq .sha
if ($LASTEXITCODE -ne 0 -or -not $tagObject) { throw 'The tag failed.' }
Invoke-Step 'The tag' { gh api 'repos/{owner}/{repo}/git/refs' -f "ref=refs/tags/$tag" -f "sha=$tagObject" --silent }
# The notes go through a file: PowerShell 5.1 drops the quotes inside an argument.
Invoke-Step 'The release' { gh release create $tag @files --verify-tag --title $title --notes-file $Notes }
Invoke-Step 'The release branch' { gh api 'repos/{owner}/{repo}/git/refs' -f "ref=refs/heads/release/$version" -f "sha=$head" --silent }
Invoke-Step 'git fetch' { git fetch --quiet origin --tags }
"Published $tag, and the branch release/$version."
