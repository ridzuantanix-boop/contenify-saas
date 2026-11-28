import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createSessionToken } from '../src/lib/auth/session';
import { GET } from '../src/app/api/admin/videos/route';

const userId = 'a9999999-9999-4999-8999-999999999999';

async function session(role: 'member' | 'superadmin') {
  const token = await createSessionToken({ userId, email: 'owner@example.test', fullName: 'Owner', workspaceId: 'b9999999-9999-4999-8999-999999999999', role, tier: 'free' });
  return `affimatik_session=${token}`;
}

describe('owner video archive', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('denies ordinary customers before querying any video metadata', async () => {
    const databaseFetch = vi.fn();
    vi.stubGlobal('fetch', databaseFetch);
    const response = await GET(new NextRequest('http://localhost/api/admin/videos', { headers: { cookie: await session('member') } }));
    expect(response.status).toBe(403);
    expect(databaseFetch).not.toHaveBeenCalled();
  });

  it('paginates completed customer videos without exposing private storage keys', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://database.example.test');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-test-key');
    const calls: URL[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input);
      calls.push(url);
      if (url.pathname.endsWith('/video_jobs')) {
        const jobs = Array.from({ length: 25 }, (_, index) => ({
          id: `c9999999-9999-4999-8999-${String(index).padStart(12, '0')}`,
          user_id: userId, preset_id: 'NX14', provider: 'nexabot', duration_seconds: 15,
          actual_duration_seconds: 15, output_has_audio: true,
          created_at: '2026-11-27T01:00:00Z', completed_at: '2026-11-27T01:03:00Z',
          result_video_r2_key: `private/customer/${index}.mp4`,
        }));
        return Response.json(jobs);
      }
      if (url.pathname.endsWith('/profiles')) return Response.json([{ id: userId, email: 'customer@example.test', full_name: 'Pelanggan Ujian' }]);
      throw new Error('Unexpected database query');
    }));
    const response = await GET(new NextRequest('http://localhost/api/admin/videos?styleId=NX14&page=0', { headers: { cookie: await session('superadmin') } }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.videos).toHaveLength(24);
    expect(body.hasMore).toBe(true);
    expect(body.videos[0]).toMatchObject({ styleId: 'NX14', customerEmail: 'customer@example.test', playable: true, streamUrl: '/api/videos/c9999999-9999-4999-8999-000000000000/stream' });
    expect(JSON.stringify(body)).not.toContain('private/customer/');
    expect(calls[0].searchParams.get('status')).toBe('eq.COMPLETED');
    expect(calls[0].searchParams.get('preset_id')).toBe('eq.NX14');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
});
