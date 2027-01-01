import type { DescribeMap } from '@jetstream/data-migration-engine';
import { getNotUniqueMessage } from '../migration-target-action';

const describeResult = { fields: [{ name: 'Name' }, { name: 'Code__c', unique: true }] } as DescribeMap[string];
const getMessage = (writeMode: 'create' | 'upsert' | 'update' | 'insertIfAbsent' | 'useExisting', field = 'Name') =>
  getNotUniqueMessage({ writeMode, matchKeys: [{ kind: 'fields', fields: [field] }] }, describeResult);

describe('getNotUniqueMessage', () => {
  it('says what can go wrong with each action', () => {
    expect(getMessage('create')).toBeNull();
    expect(getMessage('upsert', 'Code__c')).toBeNull();
    (['upsert', 'update'] as const).forEach((writeMode) => expect(getMessage(writeMode)).toContain('could be updated'));
    (['insertIfAbsent', 'useExisting'] as const).forEach((writeMode) => {
      expect(getMessage(writeMode)).not.toContain('updated');
      expect(getMessage(writeMode)).toContain('lookups could point to another record with the same value');
    });
  });
});
