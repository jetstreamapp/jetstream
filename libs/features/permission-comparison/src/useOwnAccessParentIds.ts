import { buildPermissionSetGroupComponentsByGroupSoql } from '@jetstream/feature/analysis-shared';
import { logger } from '@jetstream/shared/client-logger';
import { queryAll } from '@jetstream/shared/data';
import { splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { composeQuery, getField } from '@jetstreamapp/soql-parser-js';
import { useEffect, useState } from 'react';

const MAX_IDS_IN_QUERY = 200;

export interface OwnAccessParentIds {
  /** With `error` it is not known whether a change affects the connected user, which is not the same as knowing it does not */
  status: 'loading' | 'ready' | 'error';
  parentIds: ReadonlySet<string>;
}

const LOADING: OwnAccessParentIds = { status: 'loading', parentIds: new Set() };

async function fetchOwnAccessParentIds(org: SalesforceOrgUi): Promise<Set<string>> {
  const { queryResults } = await queryAll<{ PermissionSetId: string; PermissionSetGroupId: string | null }>(
    org,
    composeQuery({
      fields: [getField('PermissionSetId'), getField('PermissionSetGroupId')],
      sObject: 'PermissionSetAssignment',
      where: { left: { field: 'AssigneeId', operator: '=', value: org.userId, literalType: 'STRING' } },
    }),
  );
  const parentIds = new Set(queryResults.records.map(({ PermissionSetId }) => PermissionSetId));
  // The assignment of a group is to a permission set Salesforce generates for it, not to the ones the group is made of
  const groupIds = queryResults.records.flatMap(({ PermissionSetGroupId }) => (PermissionSetGroupId ? [PermissionSetGroupId] : []));
  for (const ids of splitArrayToMaxSize(groupIds, MAX_IDS_IN_QUERY)) {
    if (ids.length) {
      const components = await queryAll<{ PermissionSetId: string }>(org, buildPermissionSetGroupComponentsByGroupSoql(ids));
      components.queryResults.records.forEach(({ PermissionSetId }) => parentIds.add(PermissionSetId));
    }
  }
  return parentIds;
}

/**
 * Ids of the permission sets that give access to the user Jetstream is connected to the org with, including the one their
 * profile owns and the members of permission set groups. Taking access away from these can take away the access needed to
 * put it back.
 */
export function useOwnAccessParentIds(org: SalesforceOrgUi | null): OwnAccessParentIds {
  const [state, setState] = useState<OwnAccessParentIds>(LOADING);

  useEffect(() => {
    if (!org) {
      return;
    }
    let isActive = true;
    fetchOwnAccessParentIds(org)
      .then((parentIds) => isActive && setState({ status: 'ready', parentIds }))
      .catch((ex) => {
        logger.warn('[PERMISSION COMPARISON] unable to read the assignments of the connected user', ex);
        if (isActive) {
          setState({ status: 'error', parentIds: new Set() });
        }
      });
    return () => {
      isActive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [org?.uniqueId]);

  return state;
}
