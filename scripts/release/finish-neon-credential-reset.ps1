$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$secretPath = Join-Path $projectRoot 'output\release\secure\neon-database-url.dpapi'
$downloadPath = Join-Path $env:USERPROFILE 'Downloads\env.txt'
if (-not (Test-Path -LiteralPath $downloadPath)) { throw 'Neon env.txt tidak dijumpai dalam Downloads.' }
if (-not (Test-Path -LiteralPath $secretPath)) { throw 'Fail sambungan Neon lama tidak dijumpai.' }

$passwordLine = Get-Content -LiteralPath $downloadPath | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1
$userLine = Get-Content -LiteralPath $downloadPath | Where-Object { $_ -match '^PGUSER=' } | Select-Object -First 1
if (-not $passwordLine -or -not $userLine) { throw 'Fail Neon tiada medan yang diperlukan.' }
$password = $passwordLine.Substring('PGPASSWORD='.Length).Trim().Trim('"').Trim("'")
$role = $userLine.Substring('PGUSER='.Length).Trim().Trim('"').Trim("'")
if ($role -ne 'neondb_owner') { throw 'Peranan dalam fail Neon bukan neondb_owner.' }
if ($password.Length -eq 0) { throw 'Kata laluan dalam fail Neon kosong.' }

$oldSecure = Get-Content -LiteralPath $secretPath -Raw | ConvertTo-SecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($oldSecure)
try {
  $oldUri = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  $builder = [UriBuilder]([Uri]$oldUri)
  if (-not $builder.Host.EndsWith('.aws.neon.tech')) { throw 'Destinasi bukan Neon.' }
  $builder.Password = $password
  $newUri = $builder.Uri.AbsoluteUri
  $env:AFFIMATIK_NEON_TRIAL_DATABASE_URL = $newUri
  Push-Location $projectRoot
  try {
    node scripts/release/neon-trial-preflight.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Sambungan Neon baharu gagal disahkan.' }
  } finally { Pop-Location }
  $newUri | ConvertTo-SecureString -AsPlainText -Force | ConvertFrom-SecureString |
    Set-Content -LiteralPath $secretPath -NoNewline
  Remove-Item -LiteralPath $downloadPath -Force
  Write-Host 'Sambungan Neon baharu disahkan dan dilindungi; fail Downloads telah dipadam.'
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  Remove-Item Env:AFFIMATIK_NEON_TRIAL_DATABASE_URL -ErrorAction SilentlyContinue
  Remove-Variable password,oldUri,newUri -ErrorAction SilentlyContinue
}
