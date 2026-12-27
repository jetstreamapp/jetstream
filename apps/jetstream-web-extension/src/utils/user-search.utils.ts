import { escapeSoqlLiteral, escapeSoqlString, isValidSalesforceRecordId } from '@jetstream/shared/ui-utils';

const USER_ID_PREFIX = '005';

export function getUserSearchSoql(searchTerm: string) {
  // Salesforce rejects the whole query if Id is compared to something that is not an Id, and a 15 character name
  // looks like one, so only User ids are treated as an Id
  const isUserId = searchTerm.startsWith(USER_ID_PREFIX) && isValidSalesforceRecordId(searchTerm);
  const escapedTerm = escapeSoqlString(searchTerm);
  return [
    `SELECT Id, Name, Alias, FORMAT(CreatedDate), Email, IsActive, Profile.Id, Profile.Name, Username, UserRole.Id, UserRole.Name, UserType`,
    `FROM User`,
    `WHERE Name LIKE '%${escapedTerm}%' OR Email LIKE '%${escapedTerm}%' OR Username LIKE '%${escapedTerm}%'`,
    isUserId ? `OR Id = '${escapeSoqlLiteral(searchTerm)}'` : '',
    `ORDER BY Name LIMIT 50`,
  ].join(' ');
}
