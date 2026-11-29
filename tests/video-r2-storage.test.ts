import { describe, expect, it } from 'vitest';
import { parseVideoRange, storeVideoInR2, videoR2Response, type VideoBucket } from '../src/lib/storage/video-r2';

function fixture() {
  const objects = new Map<string, Uint8Array>();
  let writes = 0;
  const bucket: VideoBucket = {
    async head(key) { const bytes = objects.get(key); return bytes ? { size: bytes.length } : null; },
    async get(key, options) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const range = options?.range;
      const selected = range ? bytes.slice(range.offset, range.offset + range.length) : bytes;
      return { size: bytes.length, body: new ReadableStream({ start(controller) { controller.enqueue(selected); controller.close(); } }) };
    },
    async put(key, value) { writes++; objects.set(key, new Uint8Array(value).slice()); },
  };
  return { bucket, objects, writes: () => writes };
}

describe('private video R2 storage', () => {
  it('stores and verifies an exact object without duplicate writes', async () => {
    const { bucket, writes } = fixture();
    const video = new Uint8Array([1, 2, 3, 4]).buffer;
    await storeVideoInR2('workspaces/a/outputs/one.mp4', video, bucket);
    await storeVideoInR2('workspaces/a/outputs/one.mp4', video, bucket);
    expect(writes()).toBe(1);
    await expect(storeVideoInR2('workspaces/a/outputs/one.mp4', new Uint8Array([9]).buffer, bucket)).rejects.toThrow(/berbeza/);
  });

  it('does not accept a successful write when the readback is corrupt', async () => {
    const { bucket, objects } = fixture();
    const originalPut = bucket.put;
    bucket.put = async (key, value, options) => {
      await originalPut(key, value, options);
      objects.set(key, new Uint8Array([7, 7, 7, 7]));
    };
    await expect(storeVideoInR2('bad', new Uint8Array([1, 2, 3, 4]).buffer, bucket)).rejects.toThrow(/disahkan/);
  });

  it('serves byte ranges and rejects unsatisfiable ranges', async () => {
    const { bucket } = fixture();
    await storeVideoInR2('one', new Uint8Array([1, 2, 3, 4]).buffer, bucket);
    const partial = await videoR2Response('one', 'bytes=1-2', bucket);
    expect(partial?.status).toBe(206);
    expect(partial?.headers.get('content-range')).toBe('bytes 1-2/4');
    expect(new Uint8Array(await partial!.arrayBuffer())).toEqual(new Uint8Array([2, 3]));
    const invalid = await videoR2Response('one', 'bytes=10-', bucket);
    expect(invalid?.status).toBe(416);
    expect(invalid?.headers.get('content-range')).toBe('bytes */4');
    expect(await videoR2Response('missing', null, bucket)).toBeNull();
  });

  it('handles suffix, open-ended, and malformed ranges', () => {
    expect(parseVideoRange('bytes=-2', 4)).toEqual({ offset: 2, length: 2 });
    expect(parseVideoRange('bytes=2-', 4)).toEqual({ offset: 2, length: 2 });
    expect(parseVideoRange('bytes=2-1', 4)).toBe('invalid');
    expect(parseVideoRange('bytes=0-1,3-4', 4)).toBe('invalid');
  });
});
