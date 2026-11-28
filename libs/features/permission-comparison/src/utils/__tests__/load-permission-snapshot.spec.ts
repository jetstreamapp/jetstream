import { describe, expect, it, vi } from 'vitest';
import { getTabScopeObjectName } from '../load-permission-snapshot';

// Only the pure tab helper is exercised here, so the libraries that talk to Salesforce are stubbed out
vi.mock('@jetstream/feature/analysis-shared', () => ({}));
vi.mock('@jetstream/feature/manage-permissions', () => ({}));
vi.mock('@jetstream/shared/data', () => ({}));

describe('getTabScopeObjectName', () => {
  it.each([
    ['standard-Account', 'Account'],
    ['My_Object__c', 'My_Object__c'],
    ['My_Web_Tab', null],
  ])('%s => %s', (tabName, expected) => {
    expect(getTabScopeObjectName(tabName)).toBe(expected);
  });
});
