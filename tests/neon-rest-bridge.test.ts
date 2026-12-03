import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createNeonRestFetch } from '../scripts/release/neon-rest-bridge.mjs';

const base = 'https://ep-dry-moon-bizdf3w4.apirest.c-5.ap-southeast-1.aws.neon.tech/neondb/rest/v1';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const env = {
  AFFIMATIK_NEON_REST_ENABLED: 'true', AFFIMATIK_NEON_DATA_API_URL: base,
  AFFIMATIK_NEON_JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  AFFIMATIK_NEON_JWT_AUDIENCE: 'affimatik-neon',
};

describe('Neon REST bridge', () => {
  it('signs only the configured Neon endpoint and does not forward the old service key', async () => {
    const raw = vi.fn(async () => new Response('[]'));
    const wrapped = createNeonRestFetch(raw, () => env);
    await wrapped(`${base}/credit_wallets?select=balance`, { headers: { apikey: 'old-key', Authorization: 'Bearer old-key' } });
    const [url, init] = raw.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/credit_wallets');
    const headers = new Headers(init.headers);
    expect(headers.has('apikey')).toBe(false);
    const token = headers.get('authorization')!.replace('Bearer ', '');
    const [head, body, signature] = token.split('.');
    expect(JSON.parse(Buffer.from(body, 'base64url').toString()).role).toBe('service_role');
    expect(verify('RSA-SHA256', Buffer.from(`${head}.${body}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    await wrapped('https://nexabot.id/api/tasks', { headers: { Authorization: 'Bearer provider-key' } });
    expect(new Headers((raw.mock.calls[1] as unknown as [string, RequestInit])[1].headers).get('authorization')).toBe('Bearer provider-key');
  });

  it('rejects an unexpected Data API destination before any request', async () => {
    const raw = vi.fn(async () => new Response('[]'));
    const wrapped = createNeonRestFetch(raw, () => ({ ...env, AFFIMATIK_NEON_DATA_API_URL: 'https://example.com/neondb/rest/v1' }));
    await expect(wrapped(`${base}/orders`)).rejects.toThrow(/Unexpected/);
    expect(raw).not.toHaveBeenCalled();
  });
});
