import publicKey from '../../src/lib/db/neon-jwks-public.json' with { type: 'json' };

export default {
  fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.pathname !== '/.well-known/jwks.json') {
      return new Response(null, { status: 404 });
    }
    return Response.json({ keys: [publicKey] }, { headers: {
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    } });
  },
};
