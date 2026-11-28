import { logger } from '@jetstream/shared/client-logger';
import type { FetchDebugLogOptions } from '@jetstream/types';
import { composeQuery, ConditionWithValueQuery, getField, Query, WhereClauseWithoutOperator } from '@jetstreamapp/soql-parser-js';
import isNumber from 'lodash/isNumber';

export function getApexLogsQuery({ userId, limit, asOfId }: FetchDebugLogOptions = {}) {
  limit = isNumber(limit) ? Math.abs(limit) : 100;
  const query: Query = {
    fields: [
      getField('Id'),
      getField('LogUser.Id'),
      getField('LogUser.Name'),
      getField('LogUser.Username'),
      getField('Application'),
      getField('Operation'),
      getField('Status'),
      getField('Location'),
      getField('LogLength'),
      getField('Request'),
      getField('RequestIdentifier'),
      getField('DurationMilliseconds'),
      getField('StartTime'),
      getField('LastModifiedDate'),
      getField('SystemModstamp'),
    ],
    sObject: 'ApexLog',
    orderBy: [{ field: 'LastModifiedDate', order: 'DESC' }],
    limit,
  };

  if (userId) {
    query.where = {
      left: {
        field: 'LogUserId',
        operator: '=',
        value: userId,
        literalType: 'STRING',
      },
    };
  }

  if (asOfId) {
    const leftClause: ConditionWithValueQuery = {
      field: 'Id',
      operator: '>',
      value: asOfId,
      literalType: 'STRING',
    };
    if (query.where) {
      query.where = { ...(query.where as WhereClauseWithoutOperator), operator: 'AND', right: { left: leftClause } };
    } else {
      query.where = { left: leftClause };
    }
  }

  const soql = composeQuery(query);
  logger.info('getApexLogsQuery()', { soql });
  return soql;
}

export function getApexLogsToDeleteQuery(userId?: string) {
  const query: Query = { fields: [getField('Id')], sObject: 'ApexLog', orderBy: [{ field: 'LastModifiedDate', order: 'DESC' }] };

  if (userId) {
    query.where = {
      left: {
        field: 'LogUserId',
        operator: '=',
        value: userId,
        literalType: 'STRING',
      },
    };
  }

  const soql = composeQuery(query);
  logger.info('getApexLogsToDeleteQuery()', { soql });
  return soql;
}

export function getTraceFlagQuery(userId: string) {
  const query: Query = {
    fields: [
      getField('Id'),
      getField('LogType'),
      getField('TracedEntityId'),
      getField('StartDate'),
      getField('ExpirationDate'),
      getField('DebugLevelId'),
    ],
    sObject: 'TraceFlag',
    orderBy: [{ field: 'ExpirationDate', order: 'DESC' }],
    limit: 1,
    where: {
      left: {
        field: 'TracedEntityId',
        operator: '=',
        value: userId,
        literalType: 'STRING',
      },
    },
  };

  const soql = composeQuery(query);
  logger.info('getTraceFlagQuery()', { soql });
  return soql;
}

export function getDebugLevelQuery() {
  const query: Query = {
    fields: [
      getField('Id'),
      getField('DeveloperName'),
      getField('MasterLabel'),
      getField('ApexCode'),
      getField('ApexProfiling'),
      getField('Callout'),
      getField('DataAccess'),
      getField('Database'),
      getField('Nba'),
      getField('System'),
      getField('Validation'),
      getField('Visualforce'),
      getField('Wave'),
      getField('Workflow'),
    ],
    sObject: 'DebugLevel',
    orderBy: [{ field: 'DeveloperName', order: 'DESC' }],
  };

  const soql = composeQuery(query);
  logger.info('getDebugLevelQuery()', { soql });
  return soql;
}

/**
 * Tooling query for every user-scoped trace flag in the org (any traced user, active or expired).
 * TracedEntity is polymorphic, so filtering to users happens client-side (see `isUserTraceFlag`)
 */
export function getAllTraceFlagsQuery() {
  const query: Query = {
    fields: [
      getField('Id'),
      getField('TracedEntityId'),
      getField('LogType'),
      getField('DebugLevelId'),
      getField('DebugLevel.DeveloperName'),
      getField('StartDate'),
      getField('ExpirationDate'),
      getField('TracedEntity.Name'),
      getField('TracedEntity.Type'),
    ],
    sObject: 'TraceFlag',
    where: {
      left: {
        field: 'LogType',
        operator: 'IN',
        value: ['USER_DEBUG', 'DEVELOPER_LOG'],
        literalType: 'STRING',
      },
    },
    orderBy: [{ field: 'ExpirationDate', order: 'DESC' }],
  };

  const soql = composeQuery(query);
  logger.info('getAllTraceFlagsQuery()', { soql });
  return soql;
}

/**
 * Escapes a value for use inside a SOQL LIKE pattern so user input is matched literally.
 * composeQuery() keeps valid escape sequences as-is, so the backslashes added here are preserved.
 */
export function escapeSoqlLikeValue(value: string) {
  return value.replace(/[\\%_']/g, (char) => `\\${char}`);
}

export function searchActiveUsersQuery(searchTerm: string) {
  const query: Query = {
    fields: [getField('Id'), getField('Name'), getField('Username'), getField('Profile.Name')],
    sObject: 'User',
    where: {
      left: { field: 'IsActive', operator: '=', value: 'true', literalType: 'BOOLEAN' },
    },
    orderBy: [{ field: 'Name', order: 'ASC' }],
    limit: 50,
  };

  const trimmedSearchTerm = searchTerm.trim();
  if (trimmedSearchTerm) {
    const likeValue = `%${escapeSoqlLikeValue(trimmedSearchTerm)}%`;
    query.where = {
      ...(query.where as WhereClauseWithoutOperator),
      operator: 'AND',
      right: {
        left: { openParen: 1, field: 'Name', operator: 'LIKE', value: likeValue, literalType: 'STRING' },
        operator: 'OR',
        right: {
          left: { field: 'Username', operator: 'LIKE', value: likeValue, literalType: 'STRING', closeParen: 1 },
        },
      },
    };
  }

  const soql = composeQuery(query);
  logger.info('searchActiveUsersQuery()', { soql });
  return soql;
}

/** Regular (non-tooling) query for the org's Automated Process user, which runs platform event triggers, flows, etc. */
export function getAutomatedProcessUserQuery() {
  const query: Query = {
    fields: [getField('Id'), getField('Name'), getField('Username')],
    sObject: 'User',
    where: {
      left: { field: 'UserType', operator: '=', value: 'AutomatedProcess', literalType: 'STRING' },
    },
    limit: 1,
  };

  const soql = composeQuery(query);
  logger.info('getAutomatedProcessUserQuery()', { soql });
  return soql;
}

/** Tooling query for the newest trace flag (active or expired) of one traced entity + log type, used to upsert instead of overlapping */
export function getTraceFlagForEntityQuery(tracedEntityId: string, logType: string) {
  const query: Query = {
    fields: [
      getField('Id'),
      getField('TracedEntityId'),
      getField('LogType'),
      getField('DebugLevelId'),
      getField('StartDate'),
      getField('ExpirationDate'),
    ],
    sObject: 'TraceFlag',
    where: {
      left: { field: 'TracedEntityId', operator: '=', value: tracedEntityId, literalType: 'STRING' },
      operator: 'AND',
      right: { left: { field: 'LogType', operator: '=', value: logType, literalType: 'STRING' } },
    },
    orderBy: [{ field: 'ExpirationDate', order: 'DESC' }],
    limit: 1,
  };

  const soql = composeQuery(query);
  logger.info('getTraceFlagForEntityQuery()', { soql });
  return soql;
}
