import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/auth/session';
import { verifyAdminAccess } from '@/lib/auth/admin-guard';
import { DurableStore } from '@/lib/db/store';
import { privateAssetResponse } from '@/lib/storage/supabase-assets';
import { videoR2Enabled, videoR2Response } from '@/lib/storage/video-r2';


export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const session = await getSessionFromRequest(req);
  const admin = await verifyAdminAccess(req);
  if (!session && !(admin.isAuthorized && admin.role === 'superadmin')) return NextResponse.json({ error: 'Sila log masuk.' }, { status: 401 });
  const { id } = await context.params;
  const job = await DurableStore.getJob(id);
  const adminQaPreview = admin.isAuthorized && admin.role === 'superadmin' && (job?.status === 'QA_PENDING' || job?.status === 'COMPLETED');
  if (!job || (!adminQaPreview && job.workspaceId !== session?.workspaceId) || !job.videoObjectKey || (job.status !== 'COMPLETED' && !adminQaPreview)) {
    return NextResponse.json({ error: 'Video tidak ditemui.' }, { status: 404 });
  }
  try {
    const range = req.headers.get('range');
    // R2 first; a missing key is a legacy Supabase object. R2 errors fail
    // closed so transient failures cannot silently drive Supabase egress.
    const upstream = (videoR2Enabled() ? await videoR2Response(job.videoObjectKey, range) : null)
      ?? await privateAssetResponse(job.videoObjectKey, range || undefined);
    if (upstream.status === 416) {
      const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' });
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) headers.set('Content-Range', contentRange);
      return new Response(null, { status: 416, headers });
    }
    if (!upstream.ok || !upstream.body) throw new Error('Video unavailable');
    const download = new URL(req.url).searchParams.get('download') === '1';
    const headers = new Headers({
      'Content-Type': 'video/mp4',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="affimatik-${job.id}.mp4"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
    });
    for (const name of ['content-length', 'content-range']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
  } catch { return NextResponse.json({ error: 'Fail video tidak tersedia.' }, { status: 503 }); }
}
