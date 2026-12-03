import { NextRequest, NextResponse } from 'next/server';
import { neonTrialEnabled } from '@/lib/db/neon-trial';
import { consumeNeonAccountToken } from '@/lib/auth/neon-account';

export async function POST(req: NextRequest) {
  if (!neonTrialEnabled()) return NextResponse.json({ error: 'Pautan tidak tersedia.' }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const token = typeof body.token === 'string' ? body.token : '';
  try {
    const verified = await consumeNeonAccountToken(token, 'verify');
    if (!verified) return NextResponse.json({ error: 'Pautan pengesahan tidak sah atau telah tamat tempoh.' }, { status: 401 });
    return NextResponse.json({ success: true });
  } catch { return NextResponse.json({ error: 'Pengesahan belum dapat diselesaikan.' }, { status: 503 }); }
}
