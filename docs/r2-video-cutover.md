# Private video R2 cutover

The video path is opt-in through `AFFIMATIK_R2_VIDEOS_ENABLED=true`. The default is off. The Worker must also have an R2 binding named `VIDEO_R2`. Keep the bucket private. Customer authorization remains in `/api/videos/[id]/stream`.

## Before enabling

1. Activate R2 on the correct Cloudflare account and review its usage billing. Create separate staging and production private buckets.
2. Add the `VIDEO_R2` binding to each corresponding Wrangler config. Deploy staging with the flag on and verify a test MP4 upload, exact readback, full playback, Safari byte-range playback, and download. Do not charge a customer wallet for this test.
3. Check that the Supabase project is serving Auth, REST and Storage again. R2 alone cannot lift a Supabase 402 quota block.
4. Enable production only after a real bucket smoke test. With the flag on, new outputs go to R2. Missing R2 keys fall back to the original Supabase object; R2 service errors return 503 instead of silently consuming Supabase egress.

## Historical MP4s

Copy each completed job's `result_video_r2_key` from the private Supabase bucket to the same private R2 key. For every copy, compare source and destination byte length and SHA-256. Record job ID, object key, source hash, destination hash, copy time and outcome. Never delete a source object during this cutover. After all 123 existing MP4s are verified, old playback can use R2 without touching Supabase Storage. Recheck the actual count at migration time.

## Rollback

While historical objects still exist in Supabase, turn the flag off to restore the old playback path **only if every new R2 output since activation has also been copied to Supabase**. Otherwise, keep R2 serving those new outputs and roll back the specific code change while retaining the R2 stream path. Never assume turning the flag off is a safe rollback after R2-only writes.
