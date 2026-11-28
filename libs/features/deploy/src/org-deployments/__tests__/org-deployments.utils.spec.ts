import { DeployMessage, DeployResult } from '@jetstream/types';
import { describe, expect, it, vi } from 'vitest';
import {
  buildPackageXmlFromDeployResult,
  DeployRequestRecord,
  getOrgDeploymentQuickDeployState,
  getOrgDeploymentsErrorMessage,
  getQueryForOrgDeployments,
  hasPurgedDeployDetails,
  isCancelableDeployment,
} from '../org-deployments.utils';

vi.mock('@jetstream/shared/data', () => ({ query: vi.fn() }));
vi.mock('@jetstream/ui', () => ({ ConfirmationModalPromise: vi.fn(), ScopedNotification: () => null }));

const NOW = new Date('2026-11-28T12:00:00.000Z');
const VALIDATION_ID = '0Afaj00000tBKjNCAW';

function getRecord(overrides: Partial<DeployRequestRecord> = {}): DeployRequestRecord {
  return {
    Id: VALIDATION_ID,
    CreatedDate: '2026-11-27T12:00:00.000+0000',
    CreatedBy: { Name: 'Jane Admin' },
    StartDate: '2026-11-27T12:00:01.000+0000',
    CompletedDate: '2026-11-27T12:05:00.000+0000',
    CheckOnly: true,
    Status: 'Succeeded',
    Type: 'Api',
    ChangeSetName: null,
    RunTestsEnabled: true,
    TestLevel: 'RunSpecifiedTests',
    NumberComponentsDeployed: 2,
    NumberComponentsTotal: 2,
    NumberComponentErrors: 0,
    NumberTestsCompleted: 1,
    NumberTestsTotal: 1,
    NumberTestErrors: 0,
    CanceledBy: null,
    ErrorMessage: null,
    StateDetail: null,
    ...overrides,
  };
}

function getState(record: DeployRequestRecord, latestDeploymentCompletedDate: Date | null = null, quickDeployed: string[] = []) {
  return getOrgDeploymentQuickDeployState(record, {
    latestDeploymentCompletedDate,
    quickDeployedValidationIds: new Set(quickDeployed),
    now: NOW,
  });
}

function getComponent(componentType: string, fullName: string, overrides: Partial<DeployMessage> = {}): DeployMessage {
  return { componentType, fullName, deleted: false, success: true, ...overrides } as DeployMessage;
}

describe('getOrgDeploymentQuickDeployState', () => {
  it('offers Quick Deploy for a recent validation that ran tests and was not superseded', () => {
    expect(getState(getRecord(), new Date('2026-11-27T11:00:00.000Z'))).toEqual({
      canQuickDeploy: true,
      unavailableReason: null,
      expiresAt: new Date('2026-12-07T12:05:00.000Z'),
    });
  });

  it.each([
    ['a deployment', { CheckOnly: false }, 'notValidation'],
    ['a failed validation', { Status: 'Failed' as const }, 'notValidation'],
    ['a running validation', { Status: 'InProgress' as const, CompletedDate: null }, 'notValidation'],
    ['a validation that ran no tests', { RunTestsEnabled: false }, 'noTests'],
    ['a validation older than 10 days', { CompletedDate: '2026-11-18T11:59:00.000+0000' }, 'expired'],
  ])('does not offer Quick Deploy for %s', (_, overrides, unavailableReason) => {
    const state = getState(getRecord(overrides));
    expect(state.canQuickDeploy).toBe(false);
    expect(state.unavailableReason).toBe(unavailableReason);
  });

  it('does not offer Quick Deploy once a later deployment completed in the org', () => {
    expect(getState(getRecord(), new Date('2026-11-27T13:00:00.000Z')).unavailableReason).toBe('superseded');
  });

  it('reports a validation that local history quick deployed as quick deployed, not superseded by its own quick deploy', () => {
    expect(getState(getRecord(), new Date('2026-11-27T13:00:00.000Z'), [VALIDATION_ID]).unavailableReason).toBe('quickDeployed');
  });
});

describe('getQueryForOrgDeployments', () => {
  it('limits the default view to validations that can still be quick deployed', () => {
    expect(getQueryForOrgDeployments('quickDeployEligible')).toContain(
      "WHERE CheckOnly = true AND Status = 'Succeeded' AND RunTestsEnabled = true AND CompletedDate = LAST_N_DAYS:10",
    );
  });

  it('includes running validations in the validations view', () => {
    expect(getQueryForOrgDeployments('validations')).toContain('WHERE CheckOnly = true ORDER BY CreatedDate DESC');
  });

  it('has no filter in the all deployments view', () => {
    expect(getQueryForOrgDeployments('all')).not.toContain('WHERE');
  });
});

describe('isCancelableDeployment', () => {
  it.each([
    ['Pending', true],
    ['InProgress', true],
    ['Finalizing', false],
    ['Canceling', false],
    ['Succeeded', false],
  ] as const)('%s is cancelable: %s', (Status, expected) => {
    expect(isCancelableDeployment(getRecord({ Status }))).toBe(expected);
  });
});

describe('getOrgDeploymentsErrorMessage', () => {
  it('explains the Salesforce permission needed to view deployments', () => {
    expect(getOrgDeploymentsErrorMessage("INVALID_TYPE: sObject type 'DeployRequest' is not supported.")).toContain(
      'Modify Metadata Through Metadata API Functions',
    );
  });

  it('passes other errors through', () => {
    expect(getOrgDeploymentsErrorMessage('Session expired')).toBe(
      'There was a problem loading the deployments in this org: Session expired',
    );
  });
});

describe('buildPackageXmlFromDeployResult', () => {
  it('groups and sorts components by type, and leaves out package.xml and deleted components', () => {
    const results = {
      details: {
        componentSuccesses: [
          getComponent('', 'package.xml'),
          getComponent('CustomLabel', 'Zeta'),
          getComponent('ApexClass', 'MyClass'),
          getComponent('CustomLabel', 'Alpha'),
          getComponent('ApexClass', 'Removed', { deleted: true }),
        ],
        componentFailures: [getComponent('ApexClass', 'BrokenClass'), getComponent('CustomLabel', 'Alpha')],
      },
    } as unknown as DeployResult;

    expect(buildPackageXmlFromDeployResult(results, '68.0')).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<Package xmlns="http://soap.sforce.com/2006/04/metadata">',
        '  <types>',
        '    <members>BrokenClass</members>',
        '    <members>MyClass</members>',
        '    <name>ApexClass</name>',
        '  </types>',
        '  <types>',
        '    <members>Alpha</members>',
        '    <members>Zeta</members>',
        '    <name>CustomLabel</name>',
        '  </types>',
        '  <version>68.0</version>',
        '</Package>',
        '',
      ].join('\n'),
    );
  });

  it('returns null when Salesforce reports no components', () => {
    expect(
      buildPackageXmlFromDeployResult({ details: { componentSuccesses: [getComponent('', 'package.xml')] } } as any, '68.0'),
    ).toBeNull();
    expect(buildPackageXmlFromDeployResult(null, '68.0')).toBeNull();
  });
});

describe('hasPurgedDeployDetails', () => {
  it('detects a finished deployment whose component details Salesforce no longer returns', () => {
    expect(hasPurgedDeployDetails({ done: true, numberComponentsTotal: 3, details: {} } as DeployResult)).toBe(true);
    expect(hasPurgedDeployDetails({ done: true, numberComponentsTotal: 3, details: '' } as unknown as DeployResult)).toBe(true);
  });

  it('is false while details are present or the deployment had no components', () => {
    expect(
      hasPurgedDeployDetails({
        done: true,
        numberComponentsTotal: 1,
        details: { componentSuccesses: [getComponent('ApexClass', 'A')] },
      } as unknown as DeployResult),
    ).toBe(false);
    expect(hasPurgedDeployDetails({ done: true, numberComponentsTotal: 0 } as DeployResult)).toBe(false);
  });
});
