import { TITLES } from '@jetstream/shared/constants';
import { useTitle } from '@jetstream/shared/ui-utils';
import { Spinner } from '@jetstream/ui';
import { fromQueryState, useQueryRestore } from '@jetstream/ui-core';
import { selectedOrgState } from '@jetstream/ui/app-state';
import { composeQuery, getField } from '@jetstreamapp/soql-parser-js';
import { useAtomValue } from 'jotai';
import { useResetAtom } from 'jotai/utils';
import { Fragment, useCallback, useEffect, useState } from 'react';
import { Outlet, useLocation, useSearchParams } from 'react-router';

export const Query = () => {
  useTitle(TITLES.QUERY);
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedOrg = useAtomValue(selectedOrgState);

  // Capture pre-fill params (e.g. from browser extension popover) once on mount
  const [initialPrefillParams] = useState(() => ({
    objectName: searchParams.get('objectName'),
    recordId: searchParams.get('recordId'),
  }));
  const querySoqlState = useAtomValue(fromQueryState.querySoqlState);
  const isTooling = useAtomValue(fromQueryState.isTooling);
  const resetSobjects = useResetAtom(fromQueryState.sObjectsState);
  const resetSelectedSObject = useResetAtom(fromQueryState.selectedSObjectState);
  const resetSObjectFilterTerm = useResetAtom(fromQueryState.sObjectFilterTerm);
  const resetQueryFieldsKey = useResetAtom(fromQueryState.queryFieldsKey);
  const resetQueryFieldsMapState = useResetAtom(fromQueryState.queryFieldsMapState);
  const resetSelectedQueryFieldsState = useResetAtom(fromQueryState.selectedQueryFieldsState);
  const resetSelectedSubqueryFieldsState = useResetAtom(fromQueryState.selectedSubqueryFieldsState);
  const resetSelectedFieldSetsState = useResetAtom(fromQueryState.selectedFieldSetsState);
  const resetQueryFiltersState = useResetAtom(fromQueryState.queryFiltersState);
  const resetQueryHavingState = useResetAtom(fromQueryState.queryHavingState);
  const resetFieldFilterFunctions = useResetAtom(fromQueryState.fieldFilterFunctions);
  const resetQueryGroupByState = useResetAtom(fromQueryState.queryGroupByState);
  const resetQueryLimitSkip = useResetAtom(fromQueryState.queryLimitSkip);
  const resetQueryUsingScope = useResetAtom(fromQueryState.queryUsingScopeState);
  const resetQueryOrderByState = useResetAtom(fromQueryState.queryOrderByState);
  const resetQuerySoqlState = useResetAtom(fromQueryState.querySoqlState);

  const [priorSelectedOrg, setPriorSelectedOrg] = useState<string | null>(null);

  const [isRestoring, setIsRestoring] = useState(false);
  const startRestore = useCallback(() => setIsRestoring(true), []);
  const endRestore = useCallback(() => setIsRestoring(false), []);
  const [restore, errorMessage] = useQueryRestore(null, false, { startRestore, endRestore });

  // reset everything if the selected org changes
  useEffect(() => {
    if (selectedOrg && !priorSelectedOrg) {
      setPriorSelectedOrg(selectedOrg.uniqueId);
      const { objectName, recordId } = initialPrefillParams;
      if (objectName && location.pathname === '/query') {
        const soql = composeQuery({
          sObject: objectName,
          fields: [getField('Id')],
          where: recordId ? { left: { field: 'Id', operator: '=', value: recordId, literalType: 'STRING' } } : undefined,
        });
        restore(soql, false);
        setSearchParams(
          (prev) => {
            prev.delete('objectName');
            prev.delete('recordId');
            return prev;
          },
          { replace: true },
        );
      }
    } else if (selectedOrg && priorSelectedOrg !== selectedOrg.uniqueId) {
      const soql = querySoqlState;
      const tooling = isTooling;
      setPriorSelectedOrg(selectedOrg.uniqueId);
      resetSobjects();
      resetSelectedSObject();
      resetSObjectFilterTerm();
      resetQueryFieldsKey();
      resetQueryFieldsMapState();
      resetSelectedQueryFieldsState();
      resetSelectedSubqueryFieldsState();
      resetSelectedFieldSetsState();
      resetQueryFiltersState();
      resetQueryHavingState();
      resetFieldFilterFunctions();
      resetQueryGroupByState();
      resetQueryLimitSkip();
      resetQueryUsingScope();
      resetQueryOrderByState();
      resetQuerySoqlState();

      if (location.pathname === '/query') {
        restore(soql, tooling);
      }
    } else if (!selectedOrg?.uniqueId) {
      resetSobjects();
      resetSelectedSObject();
      resetSObjectFilterTerm();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOrg, priorSelectedOrg]);

  // safeguard to ensure that loading does not stay forever
  useEffect(() => {
    if (errorMessage && isRestoring) {
      setIsRestoring(false);
    }
  }, [errorMessage, isRestoring]);

  return (
    <Fragment>
      {isRestoring && <Spinner />}
      <Outlet />
    </Fragment>
  );
};

export default Query;
