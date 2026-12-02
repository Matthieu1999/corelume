<#
.SYNOPSIS
Signs an installer with the release key, next to it as <installer>.sig.

.DESCRIPTION
The signature is ECDSA P-256 over the SHA-256 of the file, 64 bytes. Corelume downloads it with
the installer and runs the installer only if the signature matches the public key it embeds.
The script refuses a key other than the one in src-tauri\release-key.pub.

.EXAMPLE
.\scripts\sign-release.ps1 -Installer src-tauri\target\release\bundle\nsis\Corelume_1.0.5_x64-setup.exe -Pfx D:\keys\release.pfx
#>
param(
    [Parameter(Mandatory = $true)] [string]$Installer,
    [Parameter(Mandatory = $true)] [string]$Pfx,
    # The default is the one Corelume embeds.
    [string]$PublicKey,
    # Asked for when not given.
    [Security.SecureString]$Password
)
$ErrorActionPreference = 'Stop'
# Not a parameter default: under powershell -File, PowerShell 5.1 leaves $PSScriptRoot empty there.
if (-not $PublicKey) { $PublicKey = Join-Path (Split-Path $PSScriptRoot -Parent) 'src-tauri\release-key.pub' }

if (-not $Password) { $Password = Read-Host "Password of $Pfx" -AsSecureString }
# The key is loaded in memory only, never added to a Windows key store.
$flags = [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
$certificate = New-Object Security.Cryptography.X509Certificates.X509Certificate2((Resolve-Path $Pfx).Path, $Password, $flags)
$private = [Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPrivateKey($certificate)
$public = [Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPublicKey($certificate)
if (-not $private) { throw "$Pfx holds no ECDSA private key." }

$point = $public.ExportParameters($false).Q
$hex = -join (($point.X + $point.Y) | ForEach-Object { $_.ToString('x2') })
if ($hex -ne (Get-Content $PublicKey -Raw).Trim()) {
    throw "This key is not the one Corelume knows ($PublicKey): installers signed with it would be refused."
}

$sha256 = [Security.Cryptography.HashAlgorithmName]::SHA256
$bytes = [IO.File]::ReadAllBytes((Resolve-Path $Installer).Path)
$signature = $private.SignData($bytes, $sha256)
if ($signature.Length -ne 64 -or -not $public.VerifyData($bytes, $signature, $sha256)) {
    throw 'The signature does not check out.'
}
$target = "$((Resolve-Path $Installer).Path).sig"
[IO.File]::WriteAllBytes($target, $signature)
"Signed: $target"
