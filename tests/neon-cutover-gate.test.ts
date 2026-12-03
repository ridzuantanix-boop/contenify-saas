import { afterEach, describe, expect, it, vi } from 'vitest';
import { neonTrialEnabled } from '../src/lib/db/neon-trial';

const api = 'https://ep-dry-moon-bizdf3w4.apirest.c-5.ap-southeast-1.aws.neon.tech/neondb/rest/v1';
const root = api.replace(/\/rest\/v1$/, '');

afterEach(() => vi.unstubAllEnvs());

describe('Neon production cutover guard', () => {
  it('activates only when authentication, REST and assets point at the same cutover', () => {
    vi.stubEnv('DEPLOYMENT_ENV', 'production');
    vi.stubEnv('AFFIMATIK_NEON_CUTOVER_ENABLED', 'true');
    vi.stubEnv('AFFIMATIK_NEON_REST_ENABLED', 'true');
    vi.stubEnv('AFFIMATIK_NEON_ASSETS_ENABLED', 'true');
    vi.stubEnv('AFFIMATIK_NEON_TRIAL_DATABASE_URL', 'postgresql://owner:placeholder@ep-test.aws.neon.tech/neondb');
    vi.stubEnv('AFFIMATIK_NEON_DATA_API_URL', api);
    vi.stubEnv('SUPABASE_URL', root);
    expect(neonTrialEnabled()).toBe(true);
    vi.stubEnv('SUPABASE_URL', 'https://old.supabase.co');
    expect(neonTrialEnabled()).toBe(false);
    vi.stubEnv('SUPABASE_URL', root);
    vi.stubEnv('AFFIMATIK_NEON_ASSETS_ENABLED', 'false');
    expect(neonTrialEnabled()).toBe(false);
  });
});
