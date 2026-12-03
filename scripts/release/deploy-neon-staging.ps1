param([switch]$Deploy, [switch]$RealProvider)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$secureDir = Join-Path $repo 'output\release\secure'
$tempFile = Join-Path $secureDir ("neon-staging-secrets-" + [guid]::NewGuid().ToString('N') + '.json')

function Read-LocalSecret([string]$Name) {
  $secure = Get-Content -LiteralPath (Join-Path $secureDir "$Name.dpapi") -Raw | ConvertTo-SecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

try {
  $secrets = @{
    SUPABASE_ANON_KEY = Read-LocalSecret 'supabase-v9-staging-anon-key'
    SUPABASE_SERVICE_ROLE_KEY = Read-LocalSecret 'supabase-v9-staging-service-role-key'
    SESSION_SECRET = Read-LocalSecret 'staging-session-secret'
    ADMIN_ACCESS_KEY = Read-LocalSecret 'staging-admin-access-key'
    CRON_SECRET = Read-LocalSecret 'staging-cron-secret'
    STAGING_GATE_SECRET = Read-LocalSecret 'staging-gate-secret'
    RESEND_API_KEY = Read-LocalSecret 'resend-api-key'
    AFFIMATIK_NEON_TRIAL_DATABASE_URL = Read-LocalSecret 'neon-qa-database-url'
    AFFIMATIK_NEON_JWT_PRIVATE_KEY = Read-LocalSecret 'neon-service-private-key'
  }
  if ($RealProvider) { $secrets.NEXABOT_API_KEY = Read-LocalSecret 'nexabot-api-key' }
  [IO.File]::WriteAllText($tempFile, ($secrets | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
  $wrangler = Join-Path $repo 'node_modules\.bin\wrangler.cmd'
  $config = if ($RealProvider) { 'wrangler.neon-real-qa.toml' } else { 'wrangler.neon-staging.toml' }
  $arguments = @('deploy', '--config', (Join-Path $repo $config), '--secrets-file', $tempFile)
  if (-not $Deploy) { $arguments += '--dry-run' }
  Push-Location $repo
  try {
    & $wrangler @arguments
    if ($LASTEXITCODE -ne 0) { throw "Neon staging deployment failed ($LASTEXITCODE)." }
  } finally { Pop-Location }
} finally {
  if (Test-Path -LiteralPath $tempFile) { Remove-Item -LiteralPath $tempFile -Force }
  if ($secrets) { $secrets.Clear() }
}
