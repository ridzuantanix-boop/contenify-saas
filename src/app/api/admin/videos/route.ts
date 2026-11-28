import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminAccess } from '@/lib/auth/admin-guard';

const PAGE_SIZE = 24;

type VideoRow = {
  id: string;
  user_id: string | null;
  preset_id: string | null;
  provider: string;
  duration_seconds: number | null;
  actual_duration_seconds: number | null;
  output_has_audio: boolean | null;
  created_at: string;
  completed_at: string | null;
  result_video_r2_key: string | null;
};
type ProfileRow = { id: string; email: string | null; full_name: string | null };

function database() {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error('Database unavailable');
  return { base: base.replace(/\/$/, ''), headers: { apikey: key, Authorization: `Bearer ${key}` } };
}

async function rows<T>(url: string, headers: Record<string, string>): Promise<T[]> {
  const response = await fetch(url, { headers, cache: 'no-store' });
  if (!response.ok) throw new Error('Video archive unavailable');
  return response.json() as Promise<T[]>;
}

export async function GET(req: NextRequest) {
  const admin = await verifyAdminAccess(req);
  if (!admin.isAuthorized || admin.role !== 'superadmin') {
    return NextResponse.json({ error: 'Akses ditolak.' }, { status: 403 });
  }

  const search = req.nextUrl.searchParams;
  const rawPage = Number(search.get('page') || '0');
  if (!Number.isSafeInteger(rawPage) || rawPage < 0 || rawPage > 100000) {
    return NextResponse.json({ error: 'Halaman tidak sah.' }, { status: 400 });
  }
  const email = (search.get('email') || '').trim();
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return NextResponse.json({ error: 'Masukkan emel pelanggan yang sah.' }, { status: 400 });
  }
  const styleId = (search.get('styleId') || '').trim().toUpperCase();
  if (styleId && !/^NX\d{2}$/.test(styleId)) {
    return NextResponse.json({ error: 'Kod gaya tidak sah.' }, { status: 400 });
  }

  try {
    const { base, headers } = database();
    let userId: string | undefined;
    if (email) {
      const profiles = await rows<ProfileRow>(`${base}/rest/v1/profiles?select=id&email=ilike.${encodeURIComponent(email)}&limit=1`, headers);
      userId = profiles[0]?.id;
      if (!userId) return NextResponse.json({ videos: [], hasMore: false, page: rawPage }, { headers: { 'Cache-Control': 'private, no-store' } });
    }

    const params = new URLSearchParams({
      select: 'id,user_id,preset_id,provider,duration_seconds,actual_duration_seconds,output_has_audio,created_at,completed_at,result_video_r2_key',
      status: 'eq.COMPLETED',
      order: 'created_at.desc,id.desc',
      limit: String(PAGE_SIZE + 1),
      offset: String(rawPage * PAGE_SIZE),
    });
    if (userId) params.set('user_id', `eq.${userId}`);
    if (styleId) params.set('preset_id', `eq.${styleId}`);
    const jobs = await rows<VideoRow>(`${base}/rest/v1/video_jobs?${params}`, headers);
    const pageRows = jobs.slice(0, PAGE_SIZE);
    const ids = [...new Set(pageRows.map((job) => job.user_id).filter((id): id is string => Boolean(id)))];
    const profiles = ids.length
      ? await rows<ProfileRow>(`${base}/rest/v1/profiles?select=id,email,full_name&id=in.(${ids.join(',')})`, headers)
      : [];
    const owners = new Map(profiles.map((profile) => [profile.id, profile]));

    return NextResponse.json({
      videos: pageRows.map((job) => ({
        id: job.id,
        styleId: job.preset_id || '—',
        provider: job.provider,
        durationSeconds: job.actual_duration_seconds ?? job.duration_seconds,
        hasAudio: job.output_has_audio,
        createdAt: job.created_at,
        completedAt: job.completed_at,
        customerName: job.user_id ? owners.get(job.user_id)?.full_name || 'Pelanggan' : 'Pelanggan',
        customerEmail: job.user_id ? owners.get(job.user_id)?.email || '' : '',
        playable: Boolean(job.result_video_r2_key),
        streamUrl: job.result_video_r2_key ? `/api/videos/${job.id}/stream` : null,
      })),
      hasMore: jobs.length > PAGE_SIZE,
      page: rawPage,
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json({ error: 'Arkib video pelanggan tidak tersedia.' }, { status: 503 });
  }
}
