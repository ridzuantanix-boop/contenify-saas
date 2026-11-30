# Private video R2 cutover

The video path is opt-in through `AFFIMATIK_R2_VIDEOS_ENABLED=true`. The default is off. The Worker must also have an R2 binding named `VIDEO_R2`. Keep the bucket private. Customer authorization remains in `/api/videos/[id]/stream`.

## Before enabling

1. Activate R2 on the correct Cloudflare account and review its usage billing. Create separate staging and production private buckets.
2. Add the `VIDEO_R2` binding to each corresponding Wrangler config. Deploy staging with the flag on and verify a test MP4 upload, exact readback, full playback, Safari byte-range playback, and download. Do not charge a customer wallet for this test.
3. Check that the Supabase project is serving Auth, REST and Storage again. R2 alone cannot lift a Supabase 402 quota block.
4. Enable production only after a real bucket smoke test. With the flag on, new outputs go to R2. Missing R2 keys fall back to the original Supabase object; R2 service errors return 503 instead of silently consuming Supabase egress.

## Historical MP4s

Copy each completed job's `result_video_r2_key` from the private Supabase bucket to the same private R2 key. For every copy, compare source and destination byte length and SHA-256. Record job ID, object key, source hash, copy time and outcome. Never delete a source object during this cutover. The current private manifest contains 114 completed-job keys; the Supabase bucket inventory separately counted 123 MP4 objects. Reconcile the difference before claiming the historical archive is complete. Recheck both counts at migration time. `scripts/release/migrate-videos-to-r2.ps1` validates the manifest in dry-run mode and requires `-Execute` to copy and verify bytes.

## Activation record (2026-11-30)

- Private staging and production R2 buckets created in the correct Cloudflare account. Both remote buckets accepted a diagnostic MP4 and returned the exact original SHA-256.
- Staging Worker `8d41e866-b212-418e-8711-0dd406bf248e` has the staging R2 binding and feature flag on. Authenticated `/login` and `/api/styles` returned 200 through the staging gate. No paid provider or customer wallet operation was used.
- Production Worker has **not** been changed. The production bucket binding is prepared in source configuration but has not been deployed.
- Both the production Supabase project (`oudxnvazrdmnxdndpgmy`) and staging project (`bymorrozeokshzuzcdro`) still returned HTTP 402 (`exceed_cached_egress_quota`, `exceed_egress_quota`). Historical production MP4 download and migration remain blocked. A bucket-only smoke test does not prove authenticated Worker video playback.

## Rollback

While historical objects still exist in Supabase, turn the flag off to restore the old playback path **only if every new R2 output since activation has also been copied to Supabase**. Otherwise, keep R2 serving those new outputs and roll back the specific code change while retaining the R2 stream path. Never assume turning the flag off is a safe rollback after R2-only writes.
