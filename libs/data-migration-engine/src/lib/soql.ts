const SOQL_VALUE_CHUNK_SIZE = 200;
/**
 * Salesforce rejects a query once the request URL passes roughly 16k characters, so each variable part of a query
 * stays well below it. The limit applies to the URL-encoded query, where one non-Latin character takes up to nine.
 */
const SOQL_MAX_SECTION_LENGTH = 5000;
const NUMERIC_TYPES = new Set(['int', 'double', 'long', 'currency', 'percent']);
const UNQUOTED_TYPES = new Set(['boolean', 'date', 'datetime']);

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

/** Ids are compared on their first 15 characters, which is the case-sensitive form */
export function to15(id: string) {
  return id.slice(0, 15);
}
