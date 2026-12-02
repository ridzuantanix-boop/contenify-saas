import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('@neondatabase/serverless', () => ({ neon: () => query }));
vi.mock('bcryptjs', () => ({ compare: vi.fn(async (password: string) => password === 'correct-password') }));

import { authenticateNeonTrial, neonTrialWallet } from '../src/lib/db/neon-trial';

const userId = '8b7e0bcf-9a61-4d36-bca2-7464b0383924';
const workspaceId = '1b32bd07-f49c-432d-9a0d-2b129cdeccac';

describe('Neon trial identity adapter', () => {
  beforeEach(() => {
    process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL = 'postgresql://owner:private@ep-fixture.aws.neon.tech/neondb';
    query.mockImplementation(async (parts: TemplateStringsArray) => {
      const statement = parts.join('?');
      if (statement.includes('FROM affimatik_auth.users')) return [{ id: userId, email: 'customer@example.test',
        email_confirmed_at: '2026-01-01', encrypted_password: '$2b$12$fixture', full_name: 'Customer',
        tier: 'starter', default_workspace_id: workspaceId }];
      if (statement.includes('FROM public.workspace_members')) return [{ workspace_id: workspaceId, role: 'owner' }];
      if (statement.includes('FROM public.credit_wallets')) return [{ workspace_id: workspaceId, balance: 150,
        reserved_balance: 10, lifetime_granted: 160, lifetime_spent: 10, updated_at: '2026-12-03' }];
      throw new Error('Unexpected SQL');
    });
  });
  afterEach(() => { delete process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL; query.mockReset(); });

  it('preserves the existing identity, workspace and credit wallet', async () => {
    const identity = await authenticateNeonTrial('CUSTOMER@example.test', 'correct-password');
    expect(identity).toMatchObject({ userId, workspaceId, email: 'customer@example.test', role: 'owner' });
    expect(await neonTrialWallet(workspaceId)).toMatchObject({ balance: 150, reservedBalance: 10 });
  });

  it('rejects a wrong password without issuing an identity', async () => {
    expect(await authenticateNeonTrial('customer@example.test', 'wrong-password')).toBeNull();
  });

  it('rejects a missing wallet instead of creating a zero-balance account', async () => {
    query.mockImplementation(async (parts: TemplateStringsArray) => {
      const statement = parts.join('?');
      if (statement.includes('FROM affimatik_auth.users')) return [{ id: userId, email: 'customer@example.test',
        email_confirmed_at: '2026-01-01', encrypted_password: '$2b$12$fixture', full_name: 'Customer',
        tier: 'starter', default_workspace_id: workspaceId }];
      if (statement.includes('FROM public.workspace_members')) return [{ workspace_id: workspaceId, role: 'owner' }];
      return [];
    });
    await expect(authenticateNeonTrial('customer@example.test', 'correct-password'))
      .rejects.toThrow('wallet not found');
  });
});
