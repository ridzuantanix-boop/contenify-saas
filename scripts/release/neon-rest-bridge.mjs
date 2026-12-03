/** Server-only compatibility for the existing PostgREST callers during Neon cutover. */
const encoder = new TextEncoder();

function base64url(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodePem(pem) {
  const encoded = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) throw new Error('Neon signing key format is invalid.');
  return Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
}

export function configuredNeonRestBase(env) {
  if (env.AFFIMATIK_NEON_REST_ENABLED !== 'true') return null;
  const value = env.AFFIMATIK_NEON_DATA_API_URL;
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.apirest.c-5.ap-southeast-1.aws.neon.tech') ||
      url.pathname !== '/neondb/rest/v1' || url.search || url.hash) {
    throw new Error('Unexpected Neon Data API destination.');
  }
  if (!env.AFFIMATIK_NEON_JWT_PRIVATE_KEY || !env.AFFIMATIK_NEON_JWT_AUDIENCE) {
    throw new Error('Neon Data API signing configuration is incomplete.');
  }
  return url.toString().replace(/\/$/, '');
}

async function serviceToken(env) {
  const key = await crypto.subtle.importKey('pkcs8', decodePem(env.AFFIMATIK_NEON_JWT_PRIVATE_KEY),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'affimatik-neon-v1' })));
  const payload = base64url(encoder.encode(JSON.stringify({
    iss: 'affimatik.online', aud: env.AFFIMATIK_NEON_JWT_AUDIENCE, sub: 'affimatik-server',
    role: 'service_role', iat: now, exp: now + 120,
  })));
  const input = `${header}.${payload}`;
  const signed = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(input)));
  return `${input}.${base64url(signed)}`;
}

export function createNeonRestFetch(originalFetch, getEnv) {
  return async (input, init) => {
    const env = getEnv();
    const base = configuredNeonRestBase(env);
    if (!base) return originalFetch(input, init);
    const destination = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const api = new URL(base);
    if (destination.origin !== api.origin ||
        !(destination.pathname === api.pathname || destination.pathname.startsWith(`${api.pathname}/`))) {
      return originalFetch(input, init);
    }
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    headers.delete('apikey');
    headers.set('Authorization', `Bearer ${await serviceToken(env)}`);
    return originalFetch(input, { ...init, headers });
  };
}

export function installNeonRestFetch(getEnv) {
  const original = globalThis.fetch.bind(globalThis);
  globalThis.fetch = createNeonRestFetch(original, getEnv);
}
