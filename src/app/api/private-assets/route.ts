import { NextRequest } from 'next/server';
import { neonR2AssetResponse, neonR2AssetsEnabled, verifyNeonR2AssetLink } from '@/lib/storage/neon-r2-assets';

export async function GET(req: NextRequest) {
  if (!neonR2AssetsEnabled()) return new Response(null, { status: 404 });
  const key = req.nextUrl.searchParams.get('key') || '';
  const expires = req.nextUrl.searchParams.get('expires') || '';
  const sig = req.nextUrl.searchParams.get('sig') || '';
  if (!await verifyNeonR2AssetLink(key, expires, sig)) return new Response(null, { status: 403 });
  return neonR2AssetResponse(key);
}
