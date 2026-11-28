import { DeployResult, SalesforceDeployHistoryItem } from '@jetstream/types';
import { describe, expect, it, vi } from 'vitest';
import { getHistoryQuickDeployState, getQuickDeployedValidationIds, isQuickDeployRejection } from '../quick-deploy.utils';

vi.mock('@jetstream/ui', () => ({ ConfirmationModalPromise: vi.fn(), ScopedNotification: () => null }));

const NOW = new Date('2026-11-28T12:00:00.000Z');
const VALIDATION_ID = '0Afaj00000tBKjNCAW';

function getItem(results: Partial<DeployResult> = {}, overrides: Partial<SalesforceDeployHistoryItem> = {}): SalesforceDeployHistoryItem {
  return {
    key: 'org:package:2026-11-27',
    destinationOrg: { uniqueId: '00D-005', label: 'Dev Org', orgName: 'Dev' },
    start: new Date('2026-11-27T12:00:00.000Z'),
    finish: new Date('2026-11-27T12:05:00.000Z'),
    status: 'Succeeded',
    type: 'package',
    deployOptions: { checkOnly: true },
    results: {
      id: VALIDATION_ID,
      checkOnly: true,
      done: true,
      status: 'Succeeded',
      success: true,
      runTestsEnabled: true,
      completedDate: '2026-11-27T12:05:00.000Z',
      ...results,
    } as DeployResult,
    ...overrides,
  };
}

describe('getQuickDeployedValidationIds', () => {
  it('only counts quick deploys that succeeded', () => {
    const items = [
      getItem({}, { type: 'quickDeploy', validatedDeployId: 'succeeded' }),
      getItem({}, { type: 'quickDeploy', validatedDeployId: 'failed', status: 'Failed' }),
      getItem({}, { type: 'package', validatedDeployId: 'not-a-quick-deploy' }),
    ];
    expect([...getQuickDeployedValidationIds(items)]).toEqual(['succeeded']);
  });
});

describe('getHistoryQuickDeployState', () => {
  it('offers Quick Deploy for a recent validation that ran tests', () => {
    expect(getHistoryQuickDeployState(getItem(), { quickDeployedValidationIds: new Set(), isOrgConnected: true, now: NOW })).toEqual({
      canQuickDeploy: true,
      alreadyQuickDeployed: false,
      isSuperseded: false,
      expiresAt: new Date('2026-12-07T12:05:00.000Z'),
    });
  });

  it.each([
    ['a deployment that was not a validation', { checkOnly: false }],
    ['a failed validation', { status: 'Failed' as const }],
    ['an unfinished validation', { done: false }],
    ['a validation that ran no tests', { runTestsEnabled: false }],
    ['a validation older than 10 days', { completedDate: '2026-11-18T11:59:00.000Z' }],
    ['a validation without a completed date', { completedDate: undefined }],
  ])('does not offer Quick Deploy for %s', (_, results) => {
    expect(
      getHistoryQuickDeployState(getItem(results), { quickDeployedValidationIds: new Set(), isOrgConnected: true, now: NOW })
        .canQuickDeploy,
    ).toBe(false);
  });

  it('does not offer Quick Deploy for history items without results', () => {
    expect(
      getHistoryQuickDeployState(getItem({}, { results: undefined }), {
        quickDeployedValidationIds: new Set(),
        isOrgConnected: true,
        now: NOW,
      }).canQuickDeploy,
    ).toBe(false);
  });

  it('does not offer Quick Deploy once the validation was quick deployed, and reports it', () => {
    const state = getHistoryQuickDeployState(getItem(), {
      quickDeployedValidationIds: new Set([VALIDATION_ID]),
      isOrgConnected: true,
      now: NOW,
    });
    expect(state.canQuickDeploy).toBe(false);
    expect(state.alreadyQuickDeployed).toBe(true);
  });

  it('does not offer Quick Deploy when the org is no longer connected', () => {
    expect(
      getHistoryQuickDeployState(getItem(), { quickDeployedValidationIds: new Set(), isOrgConnected: false, now: NOW }).canQuickDeploy,
    ).toBe(false);
  });

  it('does not offer Quick Deploy once a later deployment completed in the org, and reports it', () => {
    const state = getHistoryQuickDeployState(getItem(), {
      quickDeployedValidationIds: new Set(),
      isOrgConnected: true,
      latestDeploymentCompletedDate: new Date('2026-11-27T13:00:00.000Z'),
      now: NOW,
    });
    expect(state.canQuickDeploy).toBe(false);
    expect(state.isSuperseded).toBe(true);
  });

  it('still offers Quick Deploy when the latest deployment completed before the validation', () => {
    const state = getHistoryQuickDeployState(getItem(), {
      quickDeployedValidationIds: new Set(),
      isOrgConnected: true,
      latestDeploymentCompletedDate: new Date('2026-11-27T11:00:00.000Z'),
      now: NOW,
    });
    expect(state.canQuickDeploy).toBe(true);
  });

  it('reports a quick deployed validation as quick deployed rather than superseded by its own quick deploy', () => {
    const state = getHistoryQuickDeployState(getItem(), {
      quickDeployedValidationIds: new Set([VALIDATION_ID]),
      isOrgConnected: true,
      latestDeploymentCompletedDate: new Date('2026-11-27T13:00:00.000Z'),
      now: NOW,
    });
    expect(state.alreadyQuickDeployed).toBe(true);
    expect(state.isSuperseded).toBe(false);
  });
});

describe('isQuickDeployRejection', () => {
  it('recognizes a validation Salesforce refused', () => {
    expect(isQuickDeployRejection('INVALID_ID_FIELD: There have been deploys in the org since the source validate happened')).toBe(true);
  });

  it.each(['Network Error', 'An unknown error has occurred (HTTP 502)', 'UNKNOWN_EXCEPTION: An unexpected error occurred'])(
    'does not treat "%s" as a refusal',
    (message) => {
      expect(isQuickDeployRejection(message)).toBe(false);
    },
  );
});
