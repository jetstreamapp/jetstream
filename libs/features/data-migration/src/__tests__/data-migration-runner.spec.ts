import type { SalesforceOrgUi } from '@jetstream/types';
import { describe, expect, it, vi } from 'vitest';
import { runMigrationRequests } from '../data-migration-runner';
import { assertValidMigrationTarget, matchUsers } from '../data-migration-utils';

const genericRequest = vi.hoisted(() => vi.fn());
vi.mock('@jetstream/shared/data', () => ({ genericRequest }));

const sourceOrg = { uniqueId: 'source', orgIsSandbox: false } as SalesforceOrgUi;
const sandboxOrg = { uniqueId: 'sandbox', orgIsSandbox: true } as SalesforceOrgUi;
const productionOrg = { uniqueId: 'prod', orgIsSandbox: false } as SalesforceOrgUi;

function options(targetOrg: SalesforceOrgUi, overrides: Record<string, unknown> = {}) {
  return { sourceOrg, targetOrg, apiVersion: 'v60.0', isCancelled: () => false, onRequestUpdate: vi.fn(), ...overrides };
}

describe('assertValidMigrationTarget', () => {
  it('rejects same-org and missing orgs, and allows production', () => {
    expect(() => assertValidMigrationTarget(sourceOrg, productionOrg)).not.toThrow();
    expect(() => assertValidMigrationTarget(sourceOrg, sourceOrg)).toThrow(/different/);
    expect(() => assertValidMigrationTarget(sourceOrg, null)).toThrow();
    expect(() => assertValidMigrationTarget(sourceOrg, sandboxOrg)).not.toThrow();
  });
});

describe('runMigrationRequests', () => {
  it('never sends a request back into the source org', async () => {
    genericRequest.mockClear();
    await expect(runMigrationRequests([{ data: [] } as any], options(sourceOrg))).rejects.toThrow(/different/);
    expect(genericRequest).not.toHaveBeenCalled();
  });

  it('stops between requests when cancelled and only targets the target org', async () => {
    genericRequest.mockReset();
    genericRequest.mockResolvedValue({ graphs: [] });
    let calls = 0;
    const result = await runMigrationRequests(
      [{ data: [] }, { data: [] }] as any,
      options(sandboxOrg, { isCancelled: () => calls++ >= 1 }),
    );
    expect(result.cancelled).toBe(true);
    expect(genericRequest).toHaveBeenCalledTimes(1);
    expect(genericRequest.mock.calls[0][0]).toBe(sandboxOrg);
  });
});

describe('matchUsers ambiguity', () => {
  it('does not guess when several target users share an email', () => {
    const matches = matchUsers(
      [{ Id: 'u1', Username: 'a@x.com', Email: 'shared@x.com' }],
      [
        { Id: 't1', Username: 'one@y.com', Email: 'shared@x.com' },
        { Id: 't2', Username: 'two@y.com', Email: 'shared@x.com' },
      ],
    );
    expect(matches).toEqual({});
  });
});
