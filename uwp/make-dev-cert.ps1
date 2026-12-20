# Creates the development signing key for the package, the same shape the other ports use:
# a self-signed code-signing cert with no password, subject CN=CMake Test Cert, kept out of git.
# Xbox Dev Mode trusts it as is; only a PC sideload needs the .cer in Trusted People.
param([string]$OutDir = (Join-Path $PSScriptRoot 'certs'))

$pfx = Join-Path $OutDir 'StarfighterUWP_TemporaryKey.pfx'
if (Test-Path $pfx) { Write-Host "dev cert already there: $pfx"; return }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$cert = New-SelfSignedCertificate -Type Custom -Subject 'CN=CMake Test Cert' -KeyUsage DigitalSignature `
  -FriendlyName 'Starfighter UWP dev' -CertStoreLocation 'Cert:\CurrentUser\My' `
  -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')

$empty = New-Object System.Security.SecureString
Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $empty | Out-Null
Export-Certificate -Cert $cert -FilePath (Join-Path $OutDir 'StarfighterUWP.cer') | Out-Null
Write-Host "dev cert written: $pfx (thumbprint $($cert.Thumbprint))"
