import { getCloudflareContext } from '@opennextjs/cloudflare';

type R2VideoObject = { size: number; body: ReadableStream<Uint8Array> };
export type VideoBucket = {
  head(key: string): Promise<{ size: number } | null>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2VideoObject | null>;
  put(key: string, value: ArrayBuffer, options?: { httpMetadata: { contentType: string } }): Promise<unknown>;
};

export function videoR2Enabled(): boolean {
  return process.env.AFFIMATIK_R2_VIDEOS_ENABLED === 'true';
}

function videoBucket(): VideoBucket {
  const bucket = (getCloudflareContext().env as unknown as { VIDEO_R2?: VideoBucket }).VIDEO_R2;
  if (!bucket) throw new Error('Storan R2 video belum dikonfigurasi.');
  return bucket;
}

async function compareStoredVideo(object: R2VideoObject | null, expected: ArrayBuffer): Promise<boolean> {
  if (!object || object.size !== expected.byteLength) return false;
  const reader = object.body.getReader();
  const original = new Uint8Array(expected);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > original.length) return false;
      for (let index = 0; index < value.length; index++) {
        if (value[index] !== original[offset + index]) return false;
      }
      offset += value.length;
    }
    return offset === original.length;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Upload and read back the exact object before any credit settlement. */
export async function storeVideoInR2(key: string, bytes: ArrayBuffer, bucket: VideoBucket = videoBucket()): Promise<void> {
  const existing = await bucket.head(key);
  if (existing) {
    if (await compareStoredVideo(await bucket.get(key), bytes)) return;
    throw new Error('Kunci video R2 sudah wujud dengan kandungan berbeza.');
  }
  await bucket.put(key, bytes, { httpMetadata: { contentType: 'video/mp4' } });
  if (!await compareStoredVideo(await bucket.get(key), bytes)) {
    throw new Error('Video R2 tidak dapat disahkan selepas muat naik.');
  }
}

export function parseVideoRange(value: string | null, size: number): { offset: number; length: number } | 'invalid' | null {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || size < 1) return 'invalid';
  const first = match[1] ? Number(match[1]) : undefined;
  const last = match[2] ? Number(match[2]) : undefined;
  if ((first !== undefined && !Number.isSafeInteger(first)) || (last !== undefined && !Number.isSafeInteger(last))) return 'invalid';
  if (first === undefined) {
    if (!last || last <= 0) return 'invalid';
    return { offset: Math.max(0, size - last), length: Math.min(size, last) };
  }
  if (first >= size || (last !== undefined && last < first)) return 'invalid';
  const end = last === undefined ? size - 1 : Math.min(last, size - 1);
  return { offset: first, length: end - first + 1 };
}

/** Null means a legacy object that may be served from Supabase. */
export async function videoR2Response(key: string, rangeHeader: string | null, bucket: VideoBucket = videoBucket()): Promise<Response | null> {
  const metadata = await bucket.head(key);
  if (!metadata) return null;
  const headers = new Headers({
    'Content-Type': 'video/mp4',
    'Content-Length': String(metadata.size),
    'Accept-Ranges': 'bytes',
  });
  const range = parseVideoRange(rangeHeader, metadata.size);
  if (range === 'invalid') {
    headers.set('Content-Range', `bytes */${metadata.size}`);
    return new Response(null, { status: 416, headers });
  }
  const object = await bucket.get(key, range ? { range } : undefined);
  if (!object) throw new Error('Video R2 hilang selepas semakan metadata.');
  if (range) {
    headers.set('Content-Length', String(range.length));
    headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${metadata.size}`);
  }
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
