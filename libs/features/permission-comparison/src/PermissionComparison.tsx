import { TITLES } from '@jetstream/shared/constants';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { useTitle } from '@jetstream/shared/ui-utils';
import { AnalysisToolsPaywall } from '@jetstream/ui-core';
import { analysisToolsAccessState, selectedOrgState, useFeatureFlag } from '@jetstream/ui/app-state';
import { useAtom, useAtomValue } from 'jotai';
import { useResetAtom } from 'jotai/utils';
import { FunctionComponent, useEffect } from 'react';
import { Navigate, Outlet } from 'react-router';
import * as fromPermissionComparisonState from './permission-comparison.state';

/**
 * Shell for **Compare Permissions**: compares profiles and permission sets between the org selected in the header
 * (source) and a second org (target), and applies chosen differences to the target.
 */
export const PermissionComparison: FunctionComponent = () => {
  useTitle(TITLES.PERMISSION_COMPARISON);
  const analysisToolsEnabled = useFeatureFlag('analysis-tools');
  const { hasAnalysisToolsAccess } = useAtomValue(analysisToolsAccessState);
  const selectedOrg = useAtomValue(selectedOrgState);
  const [selectionSourceOrgId, setSelectionSourceOrgId] = useAtom(fromPermissionComparisonState.selectionSourceOrgIdState);

  const resetTargetOrgId = useResetAtom(fromPermissionComparisonState.targetOrgIdState);
  const resetSelectedProfileKeys = useResetAtom(fromPermissionComparisonState.selectedProfileKeysState);
  const resetSelectedPermissionSetKeys = useResetAtom(fromPermissionComparisonState.selectedPermissionSetKeysState);
  const resetIncludeManaged = useResetAtom(fromPermissionComparisonState.includeManagedPermissionSetsState);
  const resetSobjects = useResetAtom(fromPermissionComparisonState.sobjectsState);
  const resetSelectedSObjects = useResetAtom(fromPermissionComparisonState.selectedSObjectsState);
  const resetComparisonRequest = useResetAtom(fromPermissionComparisonState.comparisonRequestState);

  // Every selection belongs to the source org, so none of it survives a different one. The org the selections were
  // made for is kept in state rather than a ref, so a switch made while on another page is caught on the way back in.
  const selectedOrgId = selectedOrg?.uniqueId || null;
  useEffect(() => {
    if (selectionSourceOrgId === selectedOrgId) {
      return;
    }
    setSelectionSourceOrgId(selectedOrgId);
    resetTargetOrgId();
    resetSelectedProfileKeys();
    resetSelectedPermissionSetKeys();
    resetIncludeManaged();
    resetSobjects();
    resetSelectedSObjects();
    resetComparisonRequest();
  }, [
    selectedOrgId,
    selectionSourceOrgId,
    setSelectionSourceOrgId,
    resetTargetOrgId,
    resetSelectedProfileKeys,
    resetSelectedPermissionSetKeys,
    resetIncludeManaged,
    resetSobjects,
    resetSelectedSObjects,
    resetComparisonRequest,
  ]);

  if (!analysisToolsEnabled) {
    return <Navigate to={APP_ROUTES.HOME.ROUTE} replace />;
  }
  if (!hasAnalysisToolsAccess) {
    return <AnalysisToolsPaywall featureLabel="Compare Permissions" docsPath={APP_ROUTES.PERMISSION_COMPARISON.DOCS} />;
  }
  // Child routes must not mount against the previous org's selections, so wait for the reset effect above to commit
  if (selectionSourceOrgId !== selectedOrgId) {
    return null;
  }
  return <Outlet />;
};

export default PermissionComparison;
