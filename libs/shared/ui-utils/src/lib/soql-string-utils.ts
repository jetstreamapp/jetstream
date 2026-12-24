/** One character of a SOQL string literal */
export interface SoqlStringToken {
  character: string;
  /** Written as an escape sequence, so `%` and `_` are literal characters and not LIKE wildcards */
  isEscaped: boolean;
}

const SOQL_STRING_TOKEN = /\\u([0-9a-f]{4})|\\([nrtbf"'\\_%])|[\s\S]/gi;

const CHARACTER_BY_ESCAPE_CODE: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

// A tab is valid as-is in a SOQL string
const ESCAPE_BY_CHARACTER: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\b': '\\b', '\f': '\\f' };

function escapeCharacter(character: string): string {
  return ESCAPE_BY_CHARACTER[character] ?? `\\${character}`;
}

/** Splits the content of a SOQL string literal (without the surrounding quotes) into characters, with escape sequences resolved */
export function tokenizeSoqlString(value: string): SoqlStringToken[] {
  return Array.from(value.matchAll(SOQL_STRING_TOKEN), ([match, unicode, escapeCode]): SoqlStringToken => {
    if (unicode) {
      return { character: String.fromCharCode(parseInt(unicode, 16)), isEscaped: true };
    }
    if (escapeCode) {
      return { character: CHARACTER_BY_ESCAPE_CODE[escapeCode.toLowerCase()] ?? escapeCode, isEscaped: true };
    }
    return { character: match, isEscaped: false };
  });
}

/** Escapes a value for use in a LIKE pattern, `%` is treated as a literal character */
export function escapeSoqlString(value: string) {
  if (!value) {
    return value;
  }
  return value.replace(/['\\%\n\r\f]|[\b]/g, escapeCharacter);
}

/** Escapes a value for use with any operator except LIKE, Salesforce rejects `\%` everywhere else */
export function escapeSoqlLiteral(value: string) {
  if (!value) {
    return value;
  }
  return value.replace(/['\\\n\r\f]|[\b]/g, escapeCharacter);
}

export function unescapeSoqlString(value: string) {
  if (!value || !value.includes('\\')) {
    return value;
  }
  return tokenizeSoqlString(value)
    .map(({ character }) => character)
    .join('');
}

/**
 * In the builder a `_` in a LIKE filter is always the single character wildcard. Patterns that also have a literal
 * underscore are kept with `\_` and `\\` written out, which `hasLikeEscapes` on the filter row identifies.
 */
export function escapeSoqlStringWithLikeEscapes(value: string) {
  return value.replace(/\\[\\_]|['\\%\n\r\f]|[\b]/g, (match) => (match.length === 2 ? match : escapeCharacter(match)));
}

/** Resolves the `\_` and `\\` of a value flagged with `hasLikeEscapes`, for operators that do not have wildcards */
export function removeLikeEscapes(value: string) {
  return value.replace(/\\([\\_])/g, '$1');
}
