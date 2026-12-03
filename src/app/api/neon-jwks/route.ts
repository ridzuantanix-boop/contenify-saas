import publicKey from '@/lib/db/neon-jwks-public.json';

/** Public verification key only. The private signing key stays in Worker secrets. */
export function GET() {
  return Response.json({ keys: [publicKey] }, { headers: {
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  } });
}
