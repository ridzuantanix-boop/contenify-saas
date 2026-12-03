import { afterEach, describe, expect, it } from 'vitest';
import { deleteNeonR2Asset, neonR2AssetExists, neonR2AssetResponse, signNeonR2Asset, uploadNeonR2Asset,
  verifyNeonR2AssetLink, type AssetBucket } from '../src/lib/storage/neon-r2-assets';

const key = 'workspaces/00000000-0000-4000-8000-000000000001/inputs/test.jpg';

function fixture() {
  const objects = new Map<string, { bytes: Uint8Array; mime: string }>();
  const bucket: AssetBucket = {
    async head(name) { const found = objects.get(name); return found ? { size: found.bytes.length } : null; },
    async get(name) {
      const found = objects.get(name);
      return found ? { size: found.bytes.length, httpMetadata: { contentType: found.mime },
        body: new ReadableStream({ start(controller) { controller.enqueue(found.bytes.slice()); controller.close(); } }) } : null;
    },
    async put(name, value, options) { objects.set(name, { bytes: new Uint8Array(value).slice(), mime: options.httpMetadata.contentType }); },
    async delete(name) { objects.delete(name); },
  };
  return { bucket, objects };
}

describe('Neon migration R2 asset storage', () => {
  const previousSecret = process.env.SESSION_SECRET;
  const previousBase = process.env.APP_BASE_URL;
  afterEach(() => {
    if (previousSecret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = previousSecret;
    if (previousBase === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = previousBase;
  });

  it('stores, reads, and deletes only valid private keys', async () => {
    const { bucket } = fixture();
    const image = new Uint8Array([255, 216, 255, 1]).buffer;
    expect(await neonR2AssetExists(key, bucket)).toBe(false);
    await uploadNeonR2Asset(key, image, 'image/jpeg', false, bucket);
    expect(await neonR2AssetExists(key, bucket)).toBe(true);
    const response = await neonR2AssetResponse(key, undefined, bucket);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(image));
    await expect(uploadNeonR2Asset(key, new Uint8Array([1]).buffer, 'image/jpeg', true, bucket)).rejects.toThrow();
    await deleteNeonR2Asset(key, bucket);
    expect(await neonR2AssetExists(key, bucket)).toBe(false);
    expect((await neonR2AssetResponse(key, undefined, bucket)).status).toBe(404);
    await expect(uploadNeonR2Asset('../other.jpg', image, 'image/jpeg', false, bucket)).rejects.toThrow(/tidak sah/);
  });

  it('expires signed links and blocks a changed object key', async () => {
    process.env.SESSION_SECRET = 'test-secret-with-at-least-thirty-two-characters';
    process.env.APP_BASE_URL = 'https://affimatik.online';
    const url = new URL(await signNeonR2Asset(key, 60));
    expect(url.origin).toBe('https://affimatik.online');
    const expires = url.searchParams.get('expires')!;
    const sig = url.searchParams.get('sig')!;
    expect(await verifyNeonR2AssetLink(key, expires, sig)).toBe(true);
    expect(await verifyNeonR2AssetLink(key.replace('test.jpg', 'other.jpg'), expires, sig)).toBe(false);
    expect(await verifyNeonR2AssetLink(key, String(Math.floor(Date.now() / 1000) - 1), sig)).toBe(false);
  });
});
