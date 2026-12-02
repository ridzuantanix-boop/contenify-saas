import { describe, expect, it } from 'vitest';
import { authenticateNeonTrial, neonTrialWallet } from '../src/lib/db/neon-trial';

const enabled = Boolean(process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL &&
  process.env.AFFIMATIK_QA_EMAIL && process.env.AFFIMATIK_QA_PASSWORD);

describe.skipIf(!enabled)('Neon trial live read-only login', () => {
  it('authenticates the authorized QA account without changing its wallet', async () => {
    const identity = await authenticateNeonTrial(
      process.env.AFFIMATIK_QA_EMAIL!, process.env.AFFIMATIK_QA_PASSWORD!);
    expect(identity).not.toBeNull();
    expect(identity?.emailVerified).toBe(true);
    const first = await neonTrialWallet(identity!.workspaceId);
    const second = await neonTrialWallet(identity!.workspaceId);
    expect(second).toEqual(first);
    expect(first.balance).toBeGreaterThanOrEqual(first.reservedBalance);
  });

  it('does not accept an incorrect password', async () => {
    const identity = await authenticateNeonTrial(
      process.env.AFFIMATIK_QA_EMAIL!, `${process.env.AFFIMATIK_QA_PASSWORD!}_wrong`);
    expect(identity).toBeNull();
  });
});
