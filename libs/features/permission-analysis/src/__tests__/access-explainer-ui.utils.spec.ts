import type { DescribeGlobalSObjectResult, Field } from '@jetstream/types';
import { describe, expect, it } from 'vitest';
import {
  buildQuestion,
  getHeadline,
  getNextStep,
  INITIAL_TARGET_SELECTION,
  TargetSelection,
} from '../access-explainer/access-explainer-ui.utils';

const account = { name: 'Account' } as DescribeGlobalSObjectResult;
const rating = { name: 'Rating' } as Field;
const user = { id: '005', name: 'Ada Admin', username: 'ada@example.com', isActive: true };

function select(overrides: Partial<TargetSelection>): TargetSelection {
  return { ...INITIAL_TARGET_SELECTION, ...overrides };
}

describe('buildQuestion', () => {
  it('stays null until every picker for the type has a value', () => {
    expect(buildQuestion(select({ type: 'object' }))).toBeNull();
    expect(buildQuestion(select({ type: 'field', sobject: account }))).toBeNull();
    expect(buildQuestion(select({ type: 'apex-class' }))).toBeNull();
  });

  it('builds object, field, system permission and setup entity questions from the picks', () => {
    expect(buildQuestion(select({ type: 'object', sobject: account }))).toEqual({ type: 'object', sobject: 'Account' });
    expect(buildQuestion(select({ type: 'field', sobject: account, field: rating }))).toEqual({
      type: 'field',
      sobject: 'Account',
      field: 'Account.Rating',
    });
    const option = { id: 'PermissionsApiEnabled', label: 'API Enabled', apiName: 'PermissionsApiEnabled' };
    expect(buildQuestion(select({ type: 'system-permission', optionByType: { 'system-permission': option } }))).toEqual({
      type: 'system-permission',
      permissionField: 'PermissionsApiEnabled',
      label: 'API Enabled',
    });
    const apexClass = { id: '01p', label: 'MyClass', apiName: 'ns__MyClass' };
    expect(buildQuestion(select({ type: 'apex-class', optionByType: { 'apex-class': apexClass } }))).toEqual({
      type: 'apex-class',
      id: '01p',
      name: 'ns__MyClass',
    });
  });
});

describe('getNextStep', () => {
  it('names the next missing pick', () => {
    expect(getNextStep(false, select({}))).toBe('Choose a user to get started.');
    expect(getNextStep(true, select({ type: 'field' }))).toBe('Choose an object.');
    expect(getNextStep(true, select({ type: 'field', sobject: account }))).toBe('Choose a field.');
    expect(getNextStep(true, select({ type: 'apex-class' }))).toBe('Choose an Apex class.');
  });
});

describe('getHeadline', () => {
  it('summarizes full, partial and no access', () => {
    const question = { type: 'object', sobject: 'Account' } as const;
    const read = { label: 'Read', allowed: true };
    const remove = { label: 'Delete', allowed: false };
    expect(getHeadline({ user, question, outcomes: [read] })).toBe('Ada Admin has full access to the Account object');
    expect(getHeadline({ user, question, outcomes: [read, remove] })).toBe('Ada Admin has partial access to the Account object');
    expect(getHeadline({ user, question, outcomes: [remove] })).toBe('Ada Admin has no access to the Account object');
  });

  it('uses has / does not have for permissions', () => {
    const question = { type: 'system-permission', permissionField: 'PermissionsApiEnabled', label: 'API Enabled' } as const;
    expect(getHeadline({ user, question, outcomes: [{ label: 'API Enabled', allowed: false }] })).toBe(
      'Ada Admin does not have the "API Enabled" system permission',
    );
  });
});
