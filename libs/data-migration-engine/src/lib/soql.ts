const SOQL_VALUE_CHUNK_SIZE = 200;
/**
 * Salesforce rejects a query once the request URL passes roughly 16k characters, so each variable part of a query
 * stays well below it. The limit applies to the URL-encoded query, where one non-Latin character takes up to nine.
 */
const SOQL_MAX_SECTION_LENGTH = 5000;
const NUMERIC_TYPES = new Set(['int', 'double', 'long', 'currency', 'percent']);
const UNQUOTED_TYPES = new Set(['boolean', 'date']);

/** Splits values so that no chunk has too many items or makes the URL-encoded query too long */
export function chunkValues<T>(values: T[], maxCount = SOQL_VALUE_CHUNK_SIZE, maxLength = SOQL_MAX_SECTION_LENGTH): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentLength = 0;
  values.forEach((value) => {
    const valueLength = encodeURIComponent(String(value)).length + 2;
    if (current.length && (current.length >= maxCount || currentLength + valueLength > maxLength)) {
      chunks.push(current);
      current = [];
      currentLength = 0;
    }
    current.push(value);
    currentLength += valueLength;
  });
  if (current.length) {
    chunks.push(current);
  }
  return chunks;
}

export function quoteSoqlValue(value: string) {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`;
}

/** Formats a value for a SOQL comparison. Returns null when the value cannot be compared (empty, not a number). */
export function formatSoqlValue(fieldType: string, value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (NUMERIC_TYPES.has(fieldType)) {
    return Number.isFinite(Number(value)) ? String(Number(value)) : null;
  }
  if (fieldType === 'datetime') {
    // Salesforce returns `+0000`, which SOQL does not accept back
    const time = Date.parse(String(value));
    return Number.isNaN(time) ? null : new Date(time).toISOString();
  }
  if (UNQUOTED_TYPES.has(fieldType)) {
    return String(value);
  }
  return quoteSoqlValue(String(value));
}

export function quoteIds(ids: string[]) {
  return ids.map((id) => quoteSoqlValue(id)).join(', ');
}

/** Removes a leading WHERE so user filters can be written either way */
export function cleanWhere(where: string | undefined | null) {
  return (where ?? '').trim().replace(/^where\s+/i, '');
}

/**
 * The order in which a limit picks records, for reading and for counting. The Id decides between records that are
 * otherwise equal, so that the records that are counted, read and read again are the same ones.
 */
export function getLimitOrder(orderBy: string | undefined) {
  const terms = orderBy?.trim();
  if (!terms) {
    return 'Id';
  }
  return /(^|,)\s*Id(\s|,|$)/i.test(terms) ? terms : `${terms}, Id`;
}

/**
 * Wide objects are read with several queries, each selecting part of the fields plus the Id, so the caller can merge
 * the rows. Returns one field list per query.
 */
export function splitSelectFields(fieldNames: string[], maxLength = SOQL_MAX_SECTION_LENGTH): string[][] {
  const otherFields = Array.from(new Set(fieldNames.filter((fieldName) => fieldName !== 'Id')));
  if (!otherFields.length) {
    return [['Id']];
  }
  return chunkValues(otherFields, Number.MAX_SAFE_INTEGER, maxLength).map((chunk) => ['Id', ...chunk]);
}

/** SOQL compares text without regard to case, so match values are compared the same way */
export function normalizeMatchValue(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return String(value).trim().toLowerCase();
}

const ID_15_OR_18 = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

export function looksLikeId(value: unknown): value is string {
  return typeof value === 'string' && ID_15_OR_18.test(value);
}

export function getKeyPrefix(id: string) {
  return id.slice(0, 3);
}

const ID_SUFFIX_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';

/** The 18 character form of an Id: each suffix character says which of five characters are upper case */
export function to18(id: string) {
  if (id.length !== 15) {
    return id;
  }
  const suffix = [0, 5, 10].map((start) => {
    const bits = Array.from(id.slice(start, start + 5)).reduce((sum, char, i) => sum + (/[A-Z]/.test(char) ? 1 << i : 0), 0);
    return ID_SUFFIX_CHARS[bits];
  });
  return `${id}${suffix.join('')}`;
}

/** Whether the last three characters of an 18 character Id are the ones Salesforce gives it. Made-up Ids rarely are. */
export function hasValidIdSuffix(id: string) {
  return id.length === 18 && to18(id.slice(0, 15)) === id;
}

/** Ids are compared on their first 15 characters, which is the case-sensitive form */
export function to15(id: string) {
  return id.slice(0, 15);
}
