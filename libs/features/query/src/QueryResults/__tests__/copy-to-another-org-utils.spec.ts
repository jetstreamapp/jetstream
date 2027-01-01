import { convertId15To18 } from '@jetstream/shared/ui-utils';
import { describe, expect, it } from 'vitest';
import { getCopySelection, getRowRecordId } from '../copy-to-another-org-utils';

const ID = convertId15To18('001000000000AbC');
const OTHER_ID = convertId15To18('001000000000abc');
const url = (id: string, type = 'Account') => `/services/data/v66.0/sobjects/${type}/${id}`;
const row = (id: string, type = 'Account') => ({ Id: id, attributes: { type, url: url(id, type) } });
const group = { attributes: { type: 'AggregateResult' }, expr0: 4 };

describe('getRowRecordId', () => {
  it.each([
    ['an 18 character Id', row(ID), ID],
    ['a 15 character Id', row('001000000000AbC'), ID],
    ['only the address of the record', { Name: 'A', attributes: { type: 'Account', url: url(ID) } }, ID],
    ['a group', group, null],
    ['a group by Id', { ...group, Id: ID }, null],
    ['no attributes', { Name: 'A' }, null],
    ['an Id of zeros', row('000000000000000AAA'), null],
    ['an Id with a wrong suffix', row('001000000000AbCZZZ'), null],
    ['text that is not an Id', row('something'), null],
  ])('reads a row with %s', (_name, value, expected) => {
    expect(getRowRecordId(value as never)).toBe(expected);
  });
});

describe('getCopySelection', () => {
  it('takes the object from the rows and each record once, telling Ids apart by case', () => {
    expect(getCopySelection([row(ID), row('001000000000AbC'), row(OTHER_ID)] as never, 'Other')).toEqual({
      sobject: 'Account',
      recordIds: [ID, OTHER_ID],
      problem: null,
    });
  });

  it.each([
    ['nothing is selected', [], 'Select the records to copy'],
    ['no row has an Id', [group, group], 'The selected rows have no record Id'],
    ['one row has no Id', [row(ID), row(OTHER_ID), group], '1 of the 3 selected rows has no record Id'],
    ['some rows have no Id', [row(ID), group, group], '2 of the 3 selected rows have no record Id'],
    ['rows are of two objects', [row(ID), row(convertId15To18('003000000000001'), 'Contact')], 'Account, Contact'],
  ])('says why when %s', (_name, rows, problem) => {
    expect(getCopySelection(rows as never, 'Account').problem).toContain(problem);
  });

  it('handles 100,000 rows', () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => row(convertId15To18(`001${String(i).padStart(12, '0')}`)));
    expect(getCopySelection(rows as never, 'Account').recordIds).toHaveLength(100_000);
  });
});
