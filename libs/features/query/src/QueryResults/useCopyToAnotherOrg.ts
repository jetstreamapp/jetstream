import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { isCanvasApp } from '@jetstream/shared/ui-utils';
import type { Maybe, SalesforceOrgUi, SalesforceRecord } from '@jetstream/types';
import { dataMigrationHandoffState } from '@jetstream/ui-core';
import { isBrowserExtensionState, useCanAccessTool, useFeatureFlag, useOperationAccess } from '@jetstream/ui/app-state';
import type { Query } from '@jetstreamapp/soql-parser-js';
import { useAtomValue, useSetAtom } from 'jotai';
import { useMemo } from 'react';
import { useNavigate } from 'react-router';
import { getCopySelection } from './copy-to-another-org-utils';

interface UseCopyToAnotherOrgOptions {
  selectedOrg: SalesforceOrgUi;
  sObject: Maybe<string>;
  parsedQuery: Maybe<Query>;
  selectedRows: SalesforceRecord[];
  loadedRecordCount: number;
  totalRecordCount: number;
  includesDeleted: boolean;
}

/** Starts a data migration with the selected records of a query */
export function useCopyToAnotherOrg({
  selectedOrg,
  sObject,
  parsedQuery,
  selectedRows,
  loadedRecordCount,
  totalRecordCount,
  includesDeleted,
}: UseCopyToAnotherOrgOptions) {
  const navigate = useNavigate();
  const setHandoff = useSetAtom(dataMigrationHandoffState);
  const isEnabled = useFeatureFlag('data-migration');
  const isBrowserExtension = useAtomValue(isBrowserExtensionState);
  const canAccessMigrations = useCanAccessTool('data-migration');
  const { allowed: canWrite, deniedReason } = useOperationAccess('records.write');
  // A migration needs a second org, which these two do not have
  const isOffered = isEnabled && !isBrowserExtension && !isCanvasApp();

  const { sobject, recordIds, problem } = useMemo(
    () => getCopySelection(isOffered ? selectedRows : [], sObject),
    [isOffered, selectedRows, sObject],
  );

  function getDisabledReason(): string | null {
    if (!canAccessMigrations) {
      return 'Your Jetstream access does not include Data Migration.';
    }
    if (!canWrite) {
      return deniedReason ?? 'You do not have access to write records';
    }
    return problem;
  }
  const disabledReason = getDisabledReason();

  function start() {
    if (!isOffered || disabledReason || !sobject || !recordIds.length) {
      return;
    }
    setHandoff({ orgUniqueId: selectedOrg.uniqueId, sobject, recordIds, parsedQuery, includesDeleted });
    navigate(APP_ROUTES.DATA_MIGRATION.ROUTE);
  }

  return {
    isOffered,
    label:
      problem || !recordIds.length
        ? 'Copy selected records to another org'
        : `Copy ${recordIds.length.toLocaleString()} selected ${recordIds.length === 1 ? 'record' : 'records'} to another org`,
    disabledReason,
    /** Rows that are not loaded cannot be selected, which "select all" does not say */
    hint:
      loadedRecordCount < totalRecordCount
        ? `${loadedRecordCount.toLocaleString()} of ${totalRecordCount.toLocaleString()} records are loaded. Only selected records are copied.`
        : undefined,
    start,
  };
}
