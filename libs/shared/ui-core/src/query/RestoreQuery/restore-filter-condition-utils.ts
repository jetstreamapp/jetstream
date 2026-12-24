import {
  convertFiltersToWhereClause,
  getLiteralType,
  SoqlStringToken,
  tokenizeSoqlString,
  unescapeSoqlString,
} from '@jetstream/shared/ui-utils';
import { ensureArray } from '@jetstream/shared/utils';
import { ExpressionConditionType, Field } from '@jetstream/types';
import {
  Condition,
  ConditionWithValueQuery,
  isValueFunctionCondition,
  isWhereClauseWithRightCondition,
  LiteralType,
  Operator,
  WhereClause,
} from '@jetstreamapp/soql-parser-js';
import isString from 'lodash/isString';

/** A condition that has a value, which excludes subqueries and negations */
export type RestorableCondition = Exclude<Condition, { openParen: number }>;

interface NegatableCondition {
  condition: RestorableCondition;
  isNegated: boolean;
}

function isQuoted(value: string): boolean {
  return value.startsWith(`'`);
}

function removeQuotes(value: string): string {
  return isQuoted(value) ? value.slice(1, -1) : value;
}

function isManyWildcard({ character, isEscaped }: SoqlStringToken): boolean {
  return character === '%' && !isEscaped;
}

function isWildcard({ character, isEscaped }: SoqlStringToken): boolean {
  return (character === '%' || character === '_') && !isEscaped;
}

/** Repeated `%` match the same values as one */
function tokenizeLikePattern(value: string): SoqlStringToken[] {
  return tokenizeSoqlString(removeQuotes(value)).filter(
    (token, i, tokens) => !isManyWildcard(token) || !tokens[i - 1] || !isManyWildcard(tokens[i - 1]),
  );
}

/**
 * Some conditions have no matching operator in the builder, but Salesforce returns the same records for one that does.
 * - an empty string matches the same records as null
 * - `LIKE '%'` matches every record that has a value
 * - LIKE without a wildcard is the same as equals, neither is case sensitive unless the field is
 */
export function getEquivalentCondition(condition: RestorableCondition, isNegated: boolean, field: Field): NegatableCondition {
  const operator = condition.operator?.toUpperCase();
  const { value } = condition;
  if (!isString(value) || !isQuoted(value)) {
    return { condition, isNegated };
  }

  if ((operator === '=' || operator === '!=') && value === `''`) {
    return { condition: { ...condition, value: 'NULL', literalType: 'NULL' } as RestorableCondition, isNegated };
  }

  if (operator === 'LIKE') {
    const tokens = tokenizeLikePattern(value);
    if (tokens.length === 1 && isManyWildcard(tokens[0])) {
      const equivalentOperator: Operator = isNegated ? '=' : '!=';
      return {
        condition: { ...condition, operator: equivalentOperator, value: 'NULL', literalType: 'NULL' } as RestorableCondition,
        isNegated: false,
      };
    }
    if (tokens.length > 0 && !tokens.some(isWildcard) && !field.caseSensitive) {
      const equivalentOperator: Operator = isNegated ? '!=' : '=';
      return { condition: { ...condition, operator: equivalentOperator } as RestorableCondition, isNegated: false };
    }
  }
  return { condition, isNegated };
}

/** The text between the leading and trailing `%`, in the form that is shown in the builder */
export function getLikeFilterValue(pattern: string): { value: string; hasLikeEscapes: boolean } {
  let tokens = tokenizeLikePattern(pattern);
  if (tokens.length && isManyWildcard(tokens[0])) {
    tokens = tokens.slice(1);
  }
  const lastToken = tokens.at(-1);
  if (lastToken && isManyWildcard(lastToken)) {
    tokens = tokens.slice(0, -1);
  }
  const hasLikeEscapes = tokens.some(({ character, isEscaped }) => character === '_' && isEscaped);
  const value = tokens
    .map(({ character, isEscaped }) => {
      const keepEscape = hasLikeEscapes && (character === '\\' || (character === '_' && isEscaped));
      return keepEscape ? `\\${character}` : character;
    })
    .join('');
  return { value, hasLikeEscapes };
}

/** The input for a list has one value per line, where whitespace around a value and empty lines are ignored */
export function isRepresentableAsLines(values: string[]): boolean {
  return values.every((value) => !!value && value === value.trim() && !value.includes('\n'));
}

/**
 * Unescaped values of a list. The builder writes every value of a text field as a string, so null is kept as an empty
 * string, which matches the same records. Other field types write the values as they are, including null.
 */
export function getListFilterValues(values: string[], { selected }: ExpressionConditionType): string[] {
  const isStringList = getLiteralType(selected, selected.function) === 'STRING' && ['in', 'notIn'].includes(selected.operator || '');
  return values.map((value) =>
    isStringList && !isQuoted(value) && value.toUpperCase() === 'NULL' ? '' : unescapeSoqlString(removeQuotes(value)),
  );
}

/** Text that is the same for two conditions only if Salesforce treats them the same */
function getConditionSignature(condition: RestorableCondition): string {
  const operator = condition.operator.toUpperCase();
  const { literalType } = condition;
  const target = isValueFunctionCondition(condition)
    ? { functionName: condition.fn.functionName, parameters: condition.fn.parameters }
    : { field: condition.field };
  const values = ensureArray<string>(condition.value as string | string[]).map((value, i) => {
    const valueType: LiteralType | undefined = Array.isArray(literalType) ? literalType[i] : literalType;
    if (valueType !== 'STRING') {
      return value.toUpperCase();
    }
    const content = removeQuotes(value);
    if (!content) {
      return operator === 'INCLUDES' || operator === 'EXCLUDES' ? '' : 'NULL';
    }
    const tokens = operator === 'LIKE' ? tokenizeLikePattern(value) : tokenizeSoqlString(content);
    return tokens.map((token) => [token.character, operator === 'LIKE' && isWildcard(token)]);
  });
  return `${JSON.stringify(target).toLowerCase()} ${operator} ${JSON.stringify(values)}`;
}

/** Compares the condition the builder generates for a restored filter row with the one in the query */
export function isRestoredExactly(condition: RestorableCondition, expressionCondition: ExpressionConditionType): boolean {
  const whereClause = convertFiltersToWhereClause<WhereClause>({ action: 'AND', rows: [expressionCondition] });
  if (!whereClause) {
    return false;
  }
  // A negated condition is preceded by a clause for the NOT
  const generatedCondition = (isWhereClauseWithRightCondition(whereClause)
    ? whereClause.right.left
    : whereClause.left) as ConditionWithValueQuery as RestorableCondition;
  return getConditionSignature(condition) === getConditionSignature(generatedCondition);
}
