import { parse } from 'dotenv';

/** Contains every quote character, because a value ending in a backslash can swallow the line after it */
const FOLLOWING_LINE = `NEXT_KEY=\`it's "next"\``;

/**
 * Write a value for a `.env` file so that dotenv reads back exactly the same value.
 *
 * dotenv does not unescape quotes or backslashes, so no single style of quoting works for every value. Each style is
 * tried and the first one that survives being parsed is used.
 *
 * @param {string} key only used in the error message, the value may be a secret
 * @param {string} value
 */
export function serializeEnvValue(key, value) {
  const candidates = [
    `'${value}'`,
    `\`${value}\``,
    // Only double-quoted values have escapes, and only for these two characters
    `"${value.replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`,
    value,
  ];
  const serializedValue = candidates.find((candidate) => {
    const parsed = parse(`VALUE=${candidate}\n${FOLLOWING_LINE}\n`);
    return parsed.VALUE === value && parsed.NEXT_KEY === `it's "next"` && Object.keys(parsed).length === 2;
  });
  if (serializedValue === undefined) {
    throw new Error(`The value of ${key} cannot be represented in a .env file`);
  }
  return serializedValue;
}
