import { describe, expect, it } from 'vitest';
import { getUserSearchSoql } from '../user-search.utils';

describe('getUserSearchSoql', () => {
  it.each(['005000000000001', '005000000000001AAA'])('searches by Id for the user Id %s', (id) => {
    expect(getUserSearchSoql(id)).toContain(`OR Id = '${id}'`);
  });

  it.each([
    ['15 characters', 'christophersmit'],
    ['16 characters', 'christophersmith'],
    ['18 characters', 'christophersmithjr'],
    ['another object Id', '001000000000001AAA'],
    ['longer text that starts with a user Id', `005000000000000' OR Name != 'AAA`],
  ])('does not compare Id to a search term that is not a user Id (%s)', (_description, searchTerm) => {
    expect(getUserSearchSoql(searchTerm)).not.toContain('OR Id =');
  });

  it('escapes characters that would end the string literal', () => {
    const soql = getUserSearchSoql(`O'Brien\\`);
    expect(soql.match(/LIKE '%O\\'Brien\\\\%'/g)).toHaveLength(3);
  });
});
