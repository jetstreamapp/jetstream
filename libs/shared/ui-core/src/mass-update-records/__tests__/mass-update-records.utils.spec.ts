import { SFDC_BULK_API_NULL_VALUE } from '@jetstream/shared/constants';
import * as clientData from '@jetstream/shared/data';
import { composeQuery, parseQuery } from '@jetstreamapp/soql-parser-js';
import { beforeEach, vi } from 'vitest';
import { MetadataRowConfiguration, TransformationOptions } from '../mass-update-records.types';
import {
  composeSoqlQueryCustomWhereClause,
  composeSoqlQueryOptionalCustomWhereClause,
  fetchRecordsWithRequiredFields,
  getEffectiveRecordLimit,
  getFieldsToQuery,
  getQueryFields,
  getRecordLimitError,
  getValidationSoqlQuery,
  isValidRow,
  isValidWhereClause,
  MAX_ID_QUERY_LENGTH,
  normalizeWhereClause,
  prepareRecords,
  queryAndPrepareRecordsForUpdate,
} from '../mass-update-records.utils';

vi.mock('@jetstream/shared/data');

describe('mass-update-records.utils#isValidRow', () => {
  test('Should return true if all are valid', () => {
    expect(
      isValidRow({
        configuration: [
          {
            selectedField: 'Name',
            transformationOptions: { option: 'anotherField', alternateField: 'Id' },
          },
          {
            selectedField: 'Name',
            transformationOptions: { option: 'staticValue', staticValue: 'Jenny Jenny' },
          },
          {
            selectedField: 'Name',
            criteria: 'custom',
            transformationOptions: { whereClause: `Id IN ('1', '2')` },
          },
        ],
      } as any),
    ).toBe(true);
  });

  test('Should return false if any are invalid', () => {
    expect(
      isValidRow({
        configuration: [
          {
            selectedField: 'Name',
            transformationOptions: { option: 'anotherField', alternateField: 'Id' },
          },
          {
            selectedField: 'Name',
            transformationOptions: { option: 'staticValue', staticValue: 'Jenny Jenny' },
          },
          {
            // invalid where clause
            criteria: 'custom',
            transformationOptions: { whereClause: '' },
          },
        ],
      } as any),
    ).toBe(false);
  });

  test('Should return false if no configuration', () => {
    expect(isValidRow({ configuration: null } as any)).toBe(false);
    expect(isValidRow({ configuration: [] } as any)).toBe(false);
  });

  test('Should return false if invalid configuration', () => {
    expect(isValidRow({ configuration: [{ selectedField: '' }] } as any)).toBe(false);
    expect(
      isValidRow({
        configuration: [
          {
            selectedField: 'Name',
            transformationOptions: { option: 'anotherField', alternateField: '' },
          },
        ],
      } as any),
    ).toBe(false);
    expect(
      isValidRow({
        configuration: [
          {
            selectedField: 'Name',
            transformationOptions: { option: 'staticValue', staticValue: '' },
          },
        ],
      } as any),
    ).toBe(false);
    expect(
      isValidRow({
        configuration: [
          {
            criteria: 'custom',
            transformationOptions: { whereClause: '' },
          },
        ],
      } as any),
    ).toBe(false);
    expect(
      isValidRow({
        configuration: [
          {
            criteria: 'custom',
            transformationOptions: { whereClause: 'Invalid Where Clause!' },
          },
        ],
      } as any),
    ).toBe(false);
  });
});

describe('mass-update-records.utils#normalizeWhereClause', () => {
  test('strips a leading WHERE keyword regardless of case or spacing', () => {
    expect(normalizeWhereClause('WHERE Foo = 1')).toBe('Foo = 1');
    expect(normalizeWhereClause('  where   Foo = 1  ')).toBe('Foo = 1');
    expect(normalizeWhereClause('WHERE(Foo = 1)')).toBe('(Foo = 1)');
  });

  test('leaves a clause without the keyword untouched', () => {
    expect(normalizeWhereClause('Foo = 1')).toBe('Foo = 1');
    // Only the keyword is stripped -- a field that merely starts with those letters must survive.
    expect(normalizeWhereClause('Wherehouse__c = 1')).toBe('Wherehouse__c = 1');
  });

  test('handles empty input', () => {
    expect(normalizeWhereClause(null)).toBe('');
    expect(normalizeWhereClause('')).toBe('');
  });
});

describe('mass-update-records.utils#isValidWhereClause', () => {
  test('accepts a clause that includes the WHERE keyword', () => {
    // Regression: the input stripped WHERE before validating but the consumers did not, so this
    // silently blocked the row with no error surfaced.
    expect(isValidWhereClause('WHERE Foo = 1')).toBe(true);
    expect(isValidWhereClause('Foo = 1')).toBe(true);
  });

  test('rejects empty and malformed clauses', () => {
    expect(isValidWhereClause('')).toBe(false);
    expect(isValidWhereClause(null)).toBe(false);
    expect(isValidWhereClause('WHERE')).toBe(false);
    expect(isValidWhereClause('Foo =')).toBe(false);
  });
});

describe('mass-update-records.utils#getFieldsToQuery', () => {
  test('Should return fields from configuration', () => {
    const fields = getFieldsToQuery([
      {
        selectedField: 'FirstName',
        transformationOptions: {
          criteria: 'all',
          option: 'staticValue',
          staticValue: 'Jenny Jenny',
          alternateField: null,
          whereClause: '',
        },
      },
      {
        selectedField: 'LastName',
        transformationOptions: {
          criteria: 'onlyIfBlank',
          option: 'staticValue',
          staticValue: 'Jenny Jenny',
          alternateField: null,
          whereClause: '',
        },
      },
      {
        selectedField: 'Type',
        transformationOptions: {
          criteria: 'onlyIfNotBlank',
          option: 'anotherField',
          staticValue: '',
          alternateField: 'Id',
          whereClause: '',
        },
      },
      {
        selectedField: 'Fax',
        transformationOptions: {
          criteria: 'custom',
          option: 'anotherField',
          staticValue: '',
          alternateField: 'Fax',
          whereClause: `Id = '12345'`,
        },
      },
    ]);

    expect(fields).toEqual(['Id', 'FirstName', 'LastName', 'Type', 'Fax']);
  });
});

describe('mass-update-records.utils#composeSoqlQueryOptionalCustomWhereClause', () => {
  it('Should remove where clause if any have "all" criteria', () => {
    const soql = composeSoqlQueryOptionalCustomWhereClause(
      {
        sobject: 'Contact',
        configuration: [
          {
            selectedField: 'FirstName',
            transformationOptions: {
              criteria: 'all',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
          {
            selectedField: 'LastName',
            transformationOptions: {
              criteria: 'onlyIfBlank',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
          {
            selectedField: 'Type',
            transformationOptions: {
              criteria: 'onlyIfNotBlank',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
          {
            selectedField: 'Fax',
            transformationOptions: {
              criteria: 'custom',
              option: 'anotherField',
              staticValue: '',
              alternateField: 'Fax',
              whereClause: `Id = '12345'`,
            },
          },
        ],
      } as any,
      ['Id', 'FirstName', 'LastName', 'Type', 'Fax'],
    );

    expect(soql).toBe(`SELECT Id, FirstName, LastName, Type, Fax FROM Contact`);
  });
  it('Should return a query with proper where clauses', () => {
    const config = {
      sobject: 'Contact',
      configuration: [
        {
          selectedField: 'FirstName',
          transformationOptions: {
            criteria: 'onlyIfBlank',
            option: 'staticValue',
            staticValue: 'Jenny Jenny',
            alternateField: null,
            whereClause: '',
          },
        },
        {
          selectedField: 'LastName',
          transformationOptions: {
            criteria: 'onlyIfNotBlank',
            option: 'staticValue',
            staticValue: 'Jenny Jenny',
            alternateField: null,
            whereClause: '',
          },
        },
        {
          selectedField: 'Fax',
          transformationOptions: {
            criteria: 'custom',
            option: 'anotherField',
            staticValue: '',
            alternateField: 'Fax',
            whereClause: `Id = '12345'`,
          },
        },
      ],
    } as any;
    let soql = composeSoqlQueryOptionalCustomWhereClause(config, ['Id', 'FirstName', 'LastName', 'Fax']);

    expect(soql).toBe(`SELECT Id, FirstName, LastName, Fax FROM Contact WHERE (FirstName = NULL) OR (LastName != NULL)`);

    soql = composeSoqlQueryOptionalCustomWhereClause(config, ['Count()'], { includeCustom: true });
    expect(soql).toBe(`SELECT Count() FROM Contact WHERE (FirstName = NULL) OR (LastName != NULL) OR (Id = '12345')`);
  });

  it('Should return null if no records should be processed', () => {
    const soql = composeSoqlQueryOptionalCustomWhereClause(
      {
        sobject: 'Account',
        configuration: [
          {
            selectedField: 'Fax',
            transformationOptions: {
              criteria: 'custom',
              option: 'anotherField',
              staticValue: '',
              alternateField: 'Fax',
              whereClause: `Id = '12345'`,
            },
          },
        ],
      } as any,
      ['Id', 'Fax'],
    );

    expect(soql).toBe(null);
  });
});

describe('mass-update-records.utils#composeSoqlQueryCustomWhereClause', () => {
  it('Should only return custom where clauses', () => {
    const soql = composeSoqlQueryCustomWhereClause(
      {
        sobject: 'Contact',
        configuration: [
          {
            selectedField: 'FirstName',
            transformationOptions: {
              criteria: 'all',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
          {
            selectedField: 'LastName',
            transformationOptions: {
              criteria: 'onlyIfBlank',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
          {
            selectedField: 'Type',
            transformationOptions: {
              criteria: 'onlyIfNotBlank',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
          {
            selectedField: 'Fax',
            transformationOptions: {
              criteria: 'custom',
              option: 'anotherField',
              staticValue: '',
              alternateField: 'Fax',
              whereClause: `Id = '12345'`,
            },
          },
        ],
      } as any,
      ['Id', 'FirstName', 'LastName', 'Type', 'Fax'],
    );

    expect(soql).toBe(`SELECT Id, FirstName, LastName, Type, Fax FROM Contact WHERE (Id = '12345')`);
  });

  it('Should return null if no custom where clauses', () => {
    const soql = composeSoqlQueryCustomWhereClause(
      {
        sobject: 'Contact',
        configuration: [
          {
            selectedField: 'FirstName',
            transformationOptions: {
              criteria: 'all',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
          {
            selectedField: 'LastName',
            transformationOptions: {
              criteria: 'onlyIfBlank',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
          {
            selectedField: 'Type',
            transformationOptions: {
              criteria: 'onlyIfNotBlank',
              option: 'staticValue',
              staticValue: 'Jenny Jenny',
              alternateField: null,
              whereClause: '',
            },
          },
        ],
      } as any,
      ['Id', 'FirstName', 'LastName', 'Type', 'Fax'],
    );

    expect(soql).toBe(null);
  });
});

describe('mass-update-records.utils#prepareRecords', () => {
  it('Should transform all records with static value', () => {
    const [record1, record2, record3] = prepareRecords(
      [
        { Id: '1', Name: 'Acct 1', Fax: null },
        { Id: '2', Name: 'Acct 2', Fax: null },
        { Id: '3', Name: 'Acct 3', Fax: null },
      ],
      [
        {
          selectedField: 'Name',
          transformationOptions: {
            criteria: 'all',
            option: 'staticValue',
            staticValue: 'Jenny Jenny',
            alternateField: null,
            whereClause: '',
          },
        },
        {
          selectedField: 'Fax',
          transformationOptions: { criteria: 'all', option: 'staticValue', staticValue: '867-5309', alternateField: null, whereClause: '' },
        },
      ],
    );

    expect(record1.Name).toBe('Jenny Jenny');
    expect(record1.Fax).toBe('867-5309');

    expect(record2.Name).toBe('Jenny Jenny');
    expect(record2.Fax).toBe('867-5309');

    expect(record3.Name).toBe('Jenny Jenny');
    expect(record3.Fax).toBe('867-5309');
  });

  it('Should transform all records with another field', () => {
    const [record1, record2, record3] = prepareRecords(
      [
        { Id: '1', Name: 'Acct 1', Fax: '867-5309' },
        { Id: '2', Name: 'Acct 2', Fax: '867-5309' },
        { Id: '3', Name: 'Acct 3', Fax: '867-5309' },
      ],
      [
        {
          selectedField: 'Name',
          transformationOptions: {
            criteria: 'all',
            option: 'anotherField',
            staticValue: 'Jenny Jenny',
            alternateField: 'Fax',
            whereClause: '',
          },
        },
      ],
    );

    expect(record1.Name).toBe('867-5309');
    expect(record1.Fax).toBe('867-5309');

    expect(record2.Name).toBe('867-5309');
    expect(record2.Fax).toBe('867-5309');

    expect(record3.Name).toBe('867-5309');
    expect(record3.Fax).toBe('867-5309');
  });

  it('Should transform all records based on blank/not blank', () => {
    const [record1, record2, record3] = prepareRecords(
      [
        { Id: '1', Name: 'Acct 1', Fax: '867-5309-initial', Phone: null },
        { Id: '2', Name: 'Acct 2', Fax: null, Phone: '800-867-5309' },
        { Id: '3', Name: 'Acct 3', Fax: null, Phone: '800-867-5309' },
      ],
      [
        {
          selectedField: 'Phone',
          transformationOptions: {
            criteria: 'onlyIfBlank',
            option: 'staticValue',
            staticValue: '867-5309',
            alternateField: null,
            whereClause: '',
          },
        },
        {
          selectedField: 'Fax',
          transformationOptions: {
            criteria: 'onlyIfNotBlank',
            option: 'staticValue',
            staticValue: '867-5309',
            alternateField: null,
            whereClause: '',
          },
        },
      ],
    );

    expect(record1.Name).toBe('Acct 1');
    expect(record1.Fax).toBe('867-5309');
    expect(record1.Phone).toBe('867-5309');

    expect(record2.Name).toBe('Acct 2');
    expect(record2.Fax).toBe(null);
    expect(record2.Phone).toBe(null); // set to null just for results clarity, not actually modified in SFDC

    expect(record3.Name).toBe('Acct 3');
    expect(record3.Fax).toBe(null);
    expect(record3.Phone).toBe(null); // set to null just for results clarity, not actually modified in SFDC
  });

  it('Should clear value', () => {
    const [record1, record2, record3] = prepareRecords(
      [
        { Id: '1', Name: 'Acct 1', Fax: '867-5309' },
        { Id: '2', Name: 'Acct 2', Fax: '867-5309' },
        { Id: '3', Name: 'Acct 3', Fax: '867-5309' },
      ],
      [
        {
          selectedField: 'Name',
          transformationOptions: {
            criteria: 'all',
            option: 'null',
            staticValue: '',
            alternateField: '',
            whereClause: '',
          },
        },
        {
          selectedField: 'Fax',
          transformationOptions: {
            criteria: 'all',
            option: 'null',
            staticValue: '',
            alternateField: '',
            whereClause: '',
          },
        },
      ],
    );

    expect(record1.Name).toBe('#N/A');
    expect(record1.Fax).toBe('#N/A');

    expect(record2.Name).toBe('#N/A');
    expect(record2.Fax).toBe('#N/A');

    expect(record3.Name).toBe('#N/A');
    expect(record3.Fax).toBe('#N/A');
  });

  it('Should update records with custom criteria', () => {
    const [record1, record2, record3] = prepareRecords(
      [
        { Id: '1', Name: 'Acct 1' },
        { Id: '2', Name: 'Acct 2' },
        { Id: '3', Name: 'Acct 3' },
      ],
      [
        {
          selectedField: 'Name',
          transformationOptions: {
            criteria: 'custom',
            option: 'staticValue',
            staticValue: 'Jenny Jenny',
            alternateField: null,
            whereClause: 'Id = 1 OR Id = 3',
          },
        },
      ],
      new Set(['1', '3']),
    );

    expect(record1.Name).toBe('Jenny Jenny');
    expect(record2.Name).toBe(null);
    expect(record3.Name).toBe('Jenny Jenny');
  });

  describe('value from another field that is also being updated', () => {
    function buildConfig(selectedField: string, transformationOptions: Partial<TransformationOptions>): MetadataRowConfiguration {
      return {
        selectedField,
        transformationOptions: { criteria: 'all', option: 'anotherField', staticValue: '', whereClause: '', ...transformationOptions },
      };
    }

    it('Should move a value when the source field is cleared first', () => {
      const [record] = prepareRecords(
        [{ Id: '1', Fax: '867-5309', Phone: null }],
        [buildConfig('Fax', { option: 'null' }), buildConfig('Phone', { alternateField: 'Fax' })],
      );

      expect(record).toEqual({ Id: '1', Fax: '#N/A', Phone: '867-5309' });
    });

    it('Should swap the values of two fields', () => {
      const [record] = prepareRecords(
        [{ Id: '1', Fax: 'fax', Phone: 'phone' }],
        [buildConfig('Fax', { alternateField: 'Phone' }), buildConfig('Phone', { alternateField: 'Fax' })],
      );

      expect(record).toEqual({ Id: '1', Fax: 'phone', Phone: 'fax' });
    });

    it('Should copy the value of a field which did not meet its own criteria', () => {
      const [record] = prepareRecords(
        [{ Id: '1', Fax: 'fax', Phone: 'phone' }],
        [
          buildConfig('Fax', { option: 'staticValue', staticValue: 'new', criteria: 'onlyIfBlank' }),
          buildConfig('Phone', { alternateField: 'Fax' }),
        ],
      );

      expect(record).toEqual({ Id: '1', Fax: null, Phone: 'fax' });
    });
  });
});

describe('mass-update-records.utils#record limit', () => {
  const selectedOrg = { uniqueId: 'org1' } as any;

  function buildRow({ criteria = 'all', limit }: { criteria?: string; limit?: number | null }) {
    return {
      sobject: 'Account',
      limit,
      configuration: [
        {
          selectedField: 'Industry',
          transformationOptions: {
            criteria,
            option: 'staticValue',
            staticValue: 'Tech',
            alternateField: null,
            whereClause: `Id = '12345'`,
          },
        },
      ],
    } as any;
  }

  /** A row that mixes standard criteria with custom criteria - the case a limit has to window as a union */
  function buildMixedCriteriaRow({ limit }: { limit?: number | null }) {
    return {
      sobject: 'Account',
      limit,
      configuration: [
        {
          selectedField: 'Industry',
          transformationOptions: { criteria: 'onlyIfBlank', option: 'staticValue', staticValue: 'Tech', whereClause: '' },
        },
        {
          selectedField: 'Rating',
          transformationOptions: { criteria: 'custom', option: 'staticValue', staticValue: 'Hot', whereClause: `Id = '12345'` },
        },
      ],
    } as any;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Should append the limit after the where clause', () => {
    expect(composeSoqlQueryOptionalCustomWhereClause(buildRow({ criteria: 'onlyIfBlank', limit: 5000 }), ['Id'])).toBe(
      `SELECT Id FROM Account WHERE (Industry = NULL) LIMIT 5000`,
    );
  });

  it('Should never apply the limit to the standalone custom criteria query', () => {
    expect(composeSoqlQueryCustomWhereClause(buildRow({ criteria: 'custom', limit: 5000 }), ['Id'])).toBe(
      `SELECT Id FROM Account WHERE (Id = '12345')`,
    );
  });

  it('Should append the limit when there is no where clause', () => {
    expect(composeSoqlQueryOptionalCustomWhereClause(buildRow({ limit: 5000 }), ['Id'])).toBe(`SELECT Id FROM Account LIMIT 5000`);
  });

  it('Should include the limit in the validation query', () => {
    expect(getValidationSoqlQuery(buildRow({ limit: 5000 }))).toBe(`SELECT Count() FROM Account LIMIT 5000`);
  });

  it('Should omit the limit when not provided or not meaningful', () => {
    expect(composeSoqlQueryOptionalCustomWhereClause(buildRow({}), ['Id'])).toBe(`SELECT Id FROM Account`);
    expect(composeSoqlQueryOptionalCustomWhereClause(buildRow({ limit: null }), ['Id'])).toBe(`SELECT Id FROM Account`);
    expect(composeSoqlQueryOptionalCustomWhereClause(buildRow({ limit: 0 }), ['Id'])).toBe(`SELECT Id FROM Account`);
  });

  it('Should window the union of both criteria with a single query when the row has a limit', async () => {
    // A limit must window the union that validation counted. Limiting each criteria's query separately
    // would overshoot the limit that validation counted.
    const row = buildMixedCriteriaRow({ limit: 3 });

    vi.mocked(clientData.queryAll).mockResolvedValueOnce({
      queryResults: { records: [{ Id: '001a' }, { Id: '001b' }, { Id: '001d' }], totalSize: 3, done: true },
    } as any);
    vi.mocked(clientData.queryAllFromList).mockResolvedValueOnce({
      queryResults: { records: [{ Id: '001d' }], totalSize: 1, done: true },
    } as any);

    const records = await queryAndPrepareRecordsForUpdate(row, ['Id', 'Industry', 'Rating'], selectedOrg);

    expect(clientData.queryAll).toHaveBeenCalledTimes(1);
    expect(clientData.queryAll).toHaveBeenCalledWith(
      selectedOrg,
      `SELECT Id, Industry, Rating FROM Account WHERE (Industry = NULL) OR (Id = '12345') LIMIT 3`,
      false,
      false,
      undefined,
      undefined,
    );
    expect(records.map(({ Id }) => Id)).toEqual(['001a', '001b', '001d']);
  });

  it('Should resolve custom criteria membership within the windowed records', async () => {
    const row = buildMixedCriteriaRow({ limit: 3 });

    vi.mocked(clientData.queryAll).mockResolvedValueOnce({
      queryResults: { records: [{ Id: '001a' }, { Id: '001d' }], totalSize: 2, done: true },
    } as any);
    vi.mocked(clientData.queryAllFromList).mockResolvedValueOnce({
      queryResults: { records: [{ Id: '001d' }], totalSize: 1, done: true },
    } as any);

    const records = await queryAndPrepareRecordsForUpdate(row, ['Id', 'Industry', 'Rating'], selectedOrg);

    expect(clientData.queryAllFromList).toHaveBeenCalledWith(
      selectedOrg,
      [`SELECT Id FROM Account WHERE Id IN ('001a','001d') AND ((Id = '12345'))`],
      false,
      false,
      undefined,
      undefined,
    );
    // Only the record matching the custom criteria gets the custom field's value; the other is left untouched
    expect(records).toEqual([
      { Id: '001a', Industry: 'Tech', Rating: null },
      { Id: '001d', Industry: 'Tech', Rating: 'Hot' },
    ]);
  });

  it('Should pass the abort signal to every query for a row', async () => {
    const signal = new AbortController().signal;

    vi.mocked(clientData.queryAll).mockResolvedValueOnce({
      queryResults: { records: [{ Id: '001a' }, { Id: '001d' }], totalSize: 2, done: true },
    } as any);
    vi.mocked(clientData.queryAllFromList).mockResolvedValueOnce({
      queryResults: { records: [{ Id: '001d' }], totalSize: 1, done: true },
    } as any);
    await queryAndPrepareRecordsForUpdate(buildMixedCriteriaRow({ limit: 3 }), ['Id', 'Industry', 'Rating'], selectedOrg, signal);

    const emptyResults = { queryResults: { records: [], totalSize: 0, done: true } } as any;
    vi.mocked(clientData.queryAll).mockResolvedValueOnce(emptyResults).mockResolvedValueOnce(emptyResults);
    await queryAndPrepareRecordsForUpdate(buildMixedCriteriaRow({}), ['Id', 'Industry', 'Rating'], selectedOrg, signal);

    expect(vi.mocked(clientData.queryAll).mock.calls).toHaveLength(3);
    vi.mocked(clientData.queryAll).mock.calls.forEach((call) => expect(call[5]).toBe(signal));
    expect(vi.mocked(clientData.queryAllFromList).mock.calls[0][5]).toBe(signal);
  });

  it('Should merge both criteria queries without an extra membership query when the row has no limit', async () => {
    const row = buildMixedCriteriaRow({});

    vi.mocked(clientData.queryAll)
      .mockResolvedValueOnce({
        queryResults: { records: [{ Id: '001a' }, { Id: '001b' }], totalSize: 2, done: true },
      } as any)
      .mockResolvedValueOnce({
        queryResults: { records: [{ Id: '001d' }], totalSize: 1, done: true },
      } as any);

    const records = await queryAndPrepareRecordsForUpdate(row, ['Id', 'Industry', 'Rating'], selectedOrg);

    expect(clientData.queryAll).toHaveBeenCalledTimes(2);
    expect(clientData.queryAllFromList).not.toHaveBeenCalled();
    expect(records.map(({ Id }) => Id)).toEqual(['001a', '001b', '001d']);
  });

  it('Should treat every windowed record as a custom match when all criteria are custom', async () => {
    const row = {
      sobject: 'Account',
      limit: 2,
      configuration: [
        {
          selectedField: 'Rating',
          transformationOptions: { criteria: 'custom', option: 'staticValue', staticValue: 'Hot', whereClause: `Id = '12345'` },
        },
      ],
    } as any;

    vi.mocked(clientData.queryAll).mockResolvedValueOnce({
      queryResults: { records: [{ Id: '001a' }, { Id: '001b' }], totalSize: 2, done: true },
    } as any);

    const records = await queryAndPrepareRecordsForUpdate(row, ['Id', 'Rating'], selectedOrg);

    expect(clientData.queryAllFromList).not.toHaveBeenCalled();
    expect(records.map(({ Rating }) => Rating)).toEqual(['Hot', 'Hot']);
  });

  it('Should normalize a limit that cannot mean anything to a query', () => {
    expect(getEffectiveRecordLimit(10)).toBe(10);
    expect(getEffectiveRecordLimit(null)).toBeNull();
    expect(getEffectiveRecordLimit(undefined)).toBeNull();
    expect(getEffectiveRecordLimit(0)).toBeNull();
    expect(getEffectiveRecordLimit(-1)).toBeNull();
  });

  it('Should only allow a limit of one or greater', () => {
    expect(getRecordLimitError(null)).toBeNull();
    expect(getRecordLimitError(1)).toBeNull();
    expect(getRecordLimitError(0)).toEqual(expect.any(String));
    expect(getRecordLimitError(-1)).toEqual(expect.any(String));
  });

  it('Should treat a row with an unusable limit as invalid', () => {
    const configuration = [
      {
        selectedField: 'Industry',
        transformationOptions: { criteria: 'all', option: 'staticValue', staticValue: 'Tech' },
      },
    ];
    expect(isValidRow({ configuration } as any)).toBe(true);
    expect(isValidRow({ configuration, limit: 100 } as any)).toBe(true);
    expect(isValidRow({ configuration, limit: 0 } as any)).toBe(false);
  });
});

describe('mass-update-records.utils#fetchRecordsWithRequiredFields', () => {
  const selectedOrg = { uniqueId: 'org1' } as any;
  const configuration = [
    {
      selectedField: 'Industry',
      transformationOptions: {
        criteria: 'onlyIfNotBlank',
        option: 'staticValue',
        staticValue: 'Tech',
        alternateField: null,
        whereClause: '',
      },
    },
  ] as any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Should query only the chosen records by Id when idsToInclude is provided', async () => {
    const fetchedRecords = [
      { Id: '001a', Industry: 'Finance' },
      { Id: '001b', Industry: null },
    ];
    vi.mocked(clientData.queryAllFromList).mockResolvedValue({
      queryResults: { records: fetchedRecords, totalSize: 2, done: true },
    } as any);

    const result = await fetchRecordsWithRequiredFields({
      selectedOrg,
      parsedQuery: parseQuery('SELECT Id FROM Account'),
      idsToInclude: new Set(['001a', '001b']),
      configuration,
    });

    expect(clientData.queryAll).not.toHaveBeenCalled();
    expect(clientData.queryAllFromList).toHaveBeenCalledTimes(1);
    const [org, soqlQueries] = vi.mocked(clientData.queryAllFromList).mock.calls[0];
    expect(org).toBe(selectedOrg);
    expect(soqlQueries).toEqual([`SELECT Id, Industry FROM Account WHERE Id IN ('001a','001b')`]);
    expect(result).toBe(fetchedRecords);
  });

  it('Should split large id sets into multiple length-bounded chunks that each stay under the query-URL limit', async () => {
    vi.mocked(clientData.queryAllFromList).mockResolvedValue({ queryResults: { records: [], totalSize: 0, done: true } } as any);

    // Use realistic 18-char Salesforce Ids (as returned by query results) so the length math matches production
    const ids = Array.from({ length: 2000 }, (_, index) => `001${String(index).padStart(15, '0')}`);
    await fetchRecordsWithRequiredFields({
      selectedOrg,
      parsedQuery: parseQuery('SELECT Id FROM Account'),
      idsToInclude: new Set(ids),
      configuration,
    });

    const [, soqlQueries] = vi.mocked(clientData.queryAllFromList).mock.calls[0];
    // Bounding by length (not a fixed count) is the fix for the SF 500s, so assert the guarantee directly:
    // more than one chunk is produced and every chunk stays under Salesforce's query-URL length limit.
    expect(soqlQueries.length).toBeGreaterThan(1);
    soqlQueries.forEach((soql: string) => expect(soql.length).toBeLessThanOrEqual(MAX_ID_QUERY_LENGTH));
  });

  it('Should return an empty array without querying when idsToInclude is empty', async () => {
    const result = await fetchRecordsWithRequiredFields({
      selectedOrg,
      parsedQuery: parseQuery('SELECT Id FROM Account'),
      idsToInclude: new Set(),
      configuration,
    });

    expect(result).toEqual([]);
    expect(clientData.queryAllFromList).not.toHaveBeenCalled();
    expect(clientData.queryAll).not.toHaveBeenCalled();
  });

  it('Should re-run the full query (preserving WHERE) when idsToInclude is omitted', async () => {
    const fetchedRecords = [{ Id: '001a', Industry: 'Finance' }];
    vi.mocked(clientData.queryAll).mockResolvedValue({ queryResults: { records: fetchedRecords, totalSize: 1, done: true } } as any);

    const result = await fetchRecordsWithRequiredFields({
      selectedOrg,
      parsedQuery: parseQuery(`SELECT Id FROM Account WHERE Name != null`),
      configuration,
    });

    expect(clientData.queryAllFromList).not.toHaveBeenCalled();
    expect(clientData.queryAll).toHaveBeenCalledTimes(1);
    const [, soql] = vi.mocked(clientData.queryAll).mock.calls[0];
    // composeQuery normalizes the `null` literal to `NULL`; the WHERE clause is preserved
    expect(soql).toBe(`SELECT Id, Industry FROM Account WHERE Name != NULL`);
    expect(result).toBe(fetchedRecords);
  });

  it('Should report cumulative progress against the requested id count', async () => {
    vi.mocked(clientData.queryAllFromList).mockResolvedValue({ queryResults: { records: [], totalSize: 0, done: true } } as any);
    const onProgress = vi.fn();

    await fetchRecordsWithRequiredFields({
      selectedOrg,
      parsedQuery: parseQuery('SELECT Id FROM Account'),
      idsToInclude: new Set(['001a', '001b']),
      configuration,
      onProgress,
    });

    // grab the progress callback handed to queryAllFromList and simulate a chunk completing
    const progressCallback = vi.mocked(clientData.queryAllFromList).mock.calls[0][4] as (fetched: number, total: number) => void;
    progressCallback(2, 999);
    expect(onProgress).toHaveBeenCalledWith(2, 2);
  });

  it('Should pass the abort signal through to the query layer', async () => {
    vi.mocked(clientData.queryAllFromList).mockResolvedValue({ queryResults: { records: [], totalSize: 0, done: true } } as any);
    const signal = new AbortController().signal;

    await fetchRecordsWithRequiredFields({
      selectedOrg,
      parsedQuery: parseQuery('SELECT Id FROM Account'),
      idsToInclude: new Set(['001a']),
      configuration,
      signal,
    });

    expect(vi.mocked(clientData.queryAllFromList).mock.calls[0][5]).toBe(signal);
  });
});

describe('mass-update-records.utils polymorphic "value from another field"', () => {
  const selectedOrg = { uniqueId: 'org1' } as any;

  function anotherFieldConfig(selectedField: string, alternateField: string, sobject?: string) {
    return {
      selectedField,
      transformationOptions: {
        option: 'anotherField',
        criteria: 'all',
        staticValue: '',
        whereClause: '',
        alternateField,
        alternateFieldTarget: sobject ? { relationshipName: alternateField.split('.')[0], sobject } : null,
      },
    } as any;
  }

  const selectFrom = (sObject: string, fields: ReturnType<typeof getQueryFields>) => composeQuery({ sObject, fields });

  describe('getQueryFields', () => {
    it('should select a field reached through a polymorphic lookup with TYPEOF', () => {
      const configuration = [anotherFieldConfig('LinkedIn_URL__c', 'Who.Linkedin_URL_RevOps_Validated__c', 'Contact')];
      const fields = getQueryFields(getFieldsToQuery(configuration), configuration);

      expect(selectFrom('Task', fields)).toBe(
        'SELECT Id, LinkedIn_URL__c, TYPEOF Who WHEN Contact THEN Linkedin_URL_RevOps_Validated__c END FROM Task',
      );
    });

    it('should combine fields from different objects of the same lookup into one TYPEOF', () => {
      const configuration = [
        anotherFieldConfig('LinkedIn_URL__c', 'Who.Linkedin_URL__c', 'Contact'),
        anotherFieldConfig('Website__c', 'Who.Website', 'Lead'),
        anotherFieldConfig('Other__c', 'Who.Email', 'Contact'),
      ];
      const fields = getQueryFields(getFieldsToQuery(configuration), configuration);

      expect(selectFrom('Task', fields)).toBe(
        'SELECT Id, LinkedIn_URL__c, Website__c, Other__c, TYPEOF Who WHEN Contact THEN Linkedin_URL__c, Email WHEN Lead THEN Website END FROM Task',
      );
    });

    it('should keep a relationship field as a plain path when no target was chosen', () => {
      const configuration = [anotherFieldConfig('Description', 'Account.Name')];
      const fields = getQueryFields(getFieldsToQuery(configuration), configuration);

      expect(selectFrom('Contact', fields)).toBe('SELECT Id, Description, Account.Name FROM Contact');
    });

    it('should ignore a target that does not belong to the alternate field', () => {
      const configuration = [anotherFieldConfig('Description', 'Account.Name')];
      configuration[0].transformationOptions.alternateFieldTarget = { relationshipName: 'Who', sobject: 'Contact' };

      expect(selectFrom('Contact', getQueryFields(getFieldsToQuery(configuration), configuration))).toBe(
        'SELECT Id, Description, Account.Name FROM Contact',
      );
    });

    it('should not select TYPEOF when the field was not requested, e.g. a Count() validation query', () => {
      const configuration = [anotherFieldConfig('Description', 'Who.Email', 'Contact')];

      expect(selectFrom('Task', getQueryFields(['Count()'], configuration))).toBe('SELECT Count() FROM Task');
    });

    it('should ignore a stale target once the row no longer uses another field', () => {
      const configuration = [anotherFieldConfig('Description', 'Who.Email', 'Contact')];
      configuration[0].transformationOptions.option = 'staticValue';

      expect(selectFrom('Task', getQueryFields(['Id', 'Description'], configuration))).toBe('SELECT Id, Description FROM Task');
    });
  });

  it('should use TYPEOF in the query that finds the records to update', () => {
    const row = {
      sobject: 'Task',
      configuration: [anotherFieldConfig('LinkedIn_URL__c', 'Who.Linkedin_URL_RevOps_Validated__c', 'Contact')],
    } as any;

    expect(composeSoqlQueryOptionalCustomWhereClause(row, getFieldsToQuery(row.configuration))).toBe(
      'SELECT Id, LinkedIn_URL__c, TYPEOF Who WHEN Contact THEN Linkedin_URL_RevOps_Validated__c END FROM Task',
    );
  });

  it('should use TYPEOF when re-fetching the chosen records by Id', async () => {
    vi.clearAllMocks();
    vi.mocked(clientData.queryAllFromList).mockResolvedValue({ queryResults: { records: [], totalSize: 0, done: true } } as any);

    await fetchRecordsWithRequiredFields({
      selectedOrg,
      parsedQuery: parseQuery('SELECT Id FROM Task'),
      idsToInclude: new Set(['00T1']),
      configuration: [anotherFieldConfig('LinkedIn_URL__c', 'Who.Linkedin_URL_RevOps_Validated__c', 'Contact')],
    });

    const [, soqlQueries] = vi.mocked(clientData.queryAllFromList).mock.calls[0];
    expect(soqlQueries).toEqual([
      `SELECT Id, LinkedIn_URL__c, TYPEOF Who WHEN Contact THEN Linkedin_URL_RevOps_Validated__c END FROM Task WHERE Id IN ('00T1')`,
    ]);
  });

  it('should use TYPEOF when re-running the full query', async () => {
    vi.clearAllMocks();
    vi.mocked(clientData.queryAll).mockResolvedValue({ queryResults: { records: [], totalSize: 0, done: true } } as any);

    await fetchRecordsWithRequiredFields({
      selectedOrg,
      parsedQuery: parseQuery('SELECT Id FROM Task'),
      configuration: [anotherFieldConfig('LinkedIn_URL__c', 'Who.Linkedin_URL_RevOps_Validated__c', 'Contact')],
    });

    const [, soql] = vi.mocked(clientData.queryAll).mock.calls[0];
    expect(soql).toBe('SELECT Id, LinkedIn_URL__c, TYPEOF Who WHEN Contact THEN Linkedin_URL_RevOps_Validated__c END FROM Task');
  });

  it('should read the value from the related record the TYPEOF returned', () => {
    const configuration = [anotherFieldConfig('LinkedIn_URL__c', 'Who.Linkedin_URL_RevOps_Validated__c', 'Contact')];
    const records = [
      { Id: '1', LinkedIn_URL__c: 'old', Who: { attributes: { type: 'Contact' }, Linkedin_URL_RevOps_Validated__c: 'https://li/1' } },
      // A lead has no value for the Contact field, so there is nothing to copy
      { Id: '2', LinkedIn_URL__c: 'old', Who: { attributes: { type: 'Lead' } } },
    ] as any;

    const prepared = prepareRecords(records, configuration);

    expect(prepared.map(({ LinkedIn_URL__c }) => LinkedIn_URL__c)).toEqual(['https://li/1', SFDC_BULK_API_NULL_VALUE]);
  });

  it('should only copy a shared path to the destination whose chosen object matches the related record', () => {
    const configuration = [
      anotherFieldConfig('Contact_Email__c', 'Who.Email', 'Contact'),
      anotherFieldConfig('Lead_Email__c', 'Who.Email', 'Lead'),
    ];
    const records = [
      { Id: '1', Contact_Email__c: 'old', Lead_Email__c: 'old', Who: { attributes: { type: 'Lead' }, Email: 'lead@example.com' } },
    ] as any;

    const [prepared] = prepareRecords(records, configuration);

    expect(prepared.Contact_Email__c).toBe(SFDC_BULK_API_NULL_VALUE);
    expect(prepared.Lead_Email__c).toBe('lead@example.com');
  });
});
