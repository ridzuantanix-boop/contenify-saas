param(
  [string]$ManifestPath = 'output/production-health/r2-video-migration-manifest.csv',
  [switch]$Execute
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$manifest = (Resolve-Path (Join-Path $repo $ManifestPath)).Path
$rows = @(Get-Content -LiteralPath $manifest | Where-Object { $_.Trim() })
$items = @($rows | ForEach-Object {
  $parts = $_.Split(',')
  if ($parts.Count -ne 2 -or $parts[0] -notmatch '^[0-9a-f-]{36}$' -or
      $parts[1] -notmatch '^workspaces/[0-9a-f-]{36}/outputs/[0-9a-f-]{36}\.mp4$' -or
      -not $parts[1].EndsWith("/$($parts[0]).mp4")) {
    throw 'Manifest mengandungi ID atau kunci video yang tidak sah.'
  }
  [pscustomobject]@{ JobId = $parts[0]; Key = $parts[1] }
})
if (@($items | Select-Object -ExpandProperty Key -Unique).Count -ne $items.Count) {
  throw 'Manifest mengandungi kunci video berulang.'
}
Write-Output "Manifest sah: $($items.Count) video."
if (-not $Execute) { Write-Output 'Dry run sahaja; tiada fail pelanggan dipindahkan.'; exit 0 }

$securePath = Join-Path $repo 'output/release/secure/supabase-service-role-key.dpapi'
$secret = Get-Content -LiteralPath $securePath -Raw | ConvertTo-SecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
$key = $null
$tempDir = Join-Path $repo 'output/production-health/r2-migration-temp'
$ledger = Join-Path $repo 'output/production-health/r2-migration-ledger.jsonl'
$wrangler = Join-Path $repo 'node_modules/.bin/wrangler.cmd'
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
try {
  $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  $headers = @{ apikey = $key; Authorization = "Bearer $key" }
  foreach ($item in $items) {
    $source = Join-Path $tempDir ("source-$($item.JobId).mp4")
    $readback = Join-Path $tempDir ("readback-$($item.JobId).mp4")
    try {
      $url = "https://oudxnvazrdmnxdndpgmy.supabase.co/storage/v1/object/authenticated/affimatik-assets/$($item.Key)"
      $response = Invoke-WebRequest -Uri $url -Headers $headers -OutFile $source -PassThru -SkipHttpErrorCheck -TimeoutSec 120
      if ($response.StatusCode -ne 200) { throw "Supabase Storage HTTP $($response.StatusCode); migrasi dihentikan." }
      $sourceSize = (Get-Item -LiteralPath $source).Length
      if ($sourceSize -lt 32) { throw 'Fail sumber terlalu kecil untuk MP4.' }
      $stream = [IO.File]::OpenRead($source)
      try {
        $header = [byte[]]::new(8)
        if ($stream.Read($header, 0, 8) -ne 8 -or [Text.Encoding]::ASCII.GetString($header, 4, 4) -ne 'ftyp') {
          throw 'Fail sumber bukan MP4.'
        }
      } finally { $stream.Dispose() }
      $sourceHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
      $objectPath = "affimatik-private-videos-production/$($item.Key)"
      & $wrangler r2 object put $objectPath --remote --file $source --content-type video/mp4 | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'R2 upload gagal.' }
      & $wrangler r2 object get $objectPath --remote --file $readback | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'R2 readback gagal.' }
      $destinationHash = (Get-FileHash -LiteralPath $readback -Algorithm SHA256).Hash
      if ($sourceSize -ne (Get-Item -LiteralPath $readback).Length -or $sourceHash -ne $destinationHash) {
        throw 'R2 byte count atau SHA-256 tidak sepadan.'
      }
      [pscustomobject]@{
        jobId = $item.JobId; key = $item.Key; sha256 = $sourceHash
        bytes = $sourceSize; verifiedAt = (Get-Date).ToUniversalTime().ToString('o')
      } | ConvertTo-Json -Compress | Add-Content -LiteralPath $ledger
      Write-Output "Verified $($item.JobId)"
    } finally {
      foreach ($path in @($source, $readback)) {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
      }
    }
  }
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  $key = $null
  $headers = $null
}
