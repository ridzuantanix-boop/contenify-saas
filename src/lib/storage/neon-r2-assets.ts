import { getCloudflareContext } from '@opennextjs/cloudflare';

type AssetObject = { size: number; body: ReadableStream<Uint8Array>; httpMetadata?: { contentType?: string } };
export type AssetBucket = {
  head(key: string): Promise<{ size: number } | null>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<AssetObject | null>;
  put(key: string, value: ArrayBuffer, options: { httpMetadata: { contentType: string } }): Promise<unknown>;
  delete(key: string): Promise<unknown>;
};

export function neonR2AssetsEnabled(): boolean {
  return process.env.AFFIMATIK_NEON_ASSETS_ENABLED === 'true';
}

function bucket(): AssetBucket {
  const found = (getCloudflareContext().env as unknown as { VIDEO_R2?: AssetBucket }).VIDEO_R2;
  if (!found) throw new Error('Storan R2 aset belum dikonfigurasi.');
  return found;
}

function validKey(key: string): void {
  if (!/^(workspaces\/[0-9a-f-]{36}\/|system\/)[a-zA-Z0-9/_-]+\.[a-zA-Z0-9]+$/i.test(key) || key.includes('..')) {
    throw new Error('Kunci aset tidak sah.');
  }
}

async function signature(key: string, expires: number): Promise<string> {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error('Rahsia pautan aset tiada.');
  const signingKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', signingKey, new TextEncoder().encode(`${key}\n${expires}`)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function signNeonR2Asset(key: string, expiresIn = 3600): Promise<string> {
  validKey(key);
  const base = process.env.APP_BASE_URL;
  if (!base || !new URL(base).protocol.startsWith('https')) throw new Error('Domain aplikasi tidak sah.');
  const expires = Math.floor(Date.now() / 1000) + Math.min(Math.max(expiresIn, 1), 3600);
  const url = new URL('/api/private-assets', base);
  url.searchParams.set('key', key);
  url.searchParams.set('expires', String(expires));
  url.searchParams.set('sig', await signature(key, expires));
  return url.toString();
}

export async function verifyNeonR2AssetLink(key: string, expires: string, supplied: string): Promise<boolean> {
  try {
    validKey(key);
    const parsed = Number(expires);
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(parsed) || parsed < now || parsed > now + 3600 || !/^[0-9a-f]{64}$/.test(supplied)) return false;
    const expected = await signature(key, parsed);
    let mismatch = 0;
    for (let index = 0; index < expected.length; index++) mismatch |= expected.charCodeAt(index) ^ supplied.charCodeAt(index);
    return mismatch === 0;
  } catch { return false; }
}

export async function uploadNeonR2Asset(key: string, bytes: ArrayBuffer, contentType: string, allowExisting = false, store = bucket()): Promise<void> {
  validKey(key);
  const existing = await store.head(key);
  if (existing) {
    if (!allowExisting || existing.size !== bytes.byteLength) throw new Error('Kunci aset sudah digunakan.');
    const saved = await store.get(key);
    if (!saved) throw new Error('Aset sedia ada tidak dapat dibaca.');
    const old = new Uint8Array(await new Response(saved.body).arrayBuffer());
    const incoming = new Uint8Array(bytes);
    if (!old.every((value, index) => value === incoming[index])) throw new Error('Aset sedia ada berbeza.');
    return;
  }
  await store.put(key, bytes, { httpMetadata: { contentType } });
  const written = await store.head(key);
  if (!written || written.size !== bytes.byteLength) throw new Error('Aset R2 gagal disahkan selepas muat naik.');
}

export async function neonR2AssetExists(key: string, store = bucket()): Promise<boolean> {
  validKey(key);
  return Boolean(await store.head(key));
}

export async function deleteNeonR2Asset(key: string, store = bucket()): Promise<void> {
  validKey(key);
  await store.delete(key);
}

export async function neonR2AssetResponse(key: string, range?: string, store = bucket()): Promise<Response> {
  validKey(key);
  const found = await store.get(key);
  if (!found) return new Response(null, { status: 404 });
  // Image and receipt assets are small; video streams use the existing ranged VIDEO_R2 path.
  if (range) return new Response(null, { status: 416 });
  return new Response(found.body, { headers: {
    'Content-Type': found.httpMetadata?.contentType || 'application/octet-stream',
    'Content-Length': String(found.size), 'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  } });
}
