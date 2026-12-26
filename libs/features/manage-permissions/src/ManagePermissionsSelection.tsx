import { css } from '@emotion/react';
import { getPermissionsSobjectFilter } from '@jetstream/feature/analysis-shared';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import {
  formatNumber,
  getManagedPermissionSetSource,
  getPermissionSetPortableItem,
  getProfilePortableItem,
  isManagedPermissionSet,
  useNonInitialEffect,
  usePrimaryActionShortcut,
  useProfilesAndPermSets,
} from '@jetstream/shared/ui-utils';
import { pluralizeFromNumber, pluralizeIfMultiple } from '@jetstream/shared/utils';
import { SplitWrapper as Split } from '@jetstream/splitjs';
import {
  AsyncJob,
  AsyncJobNew,
  DescribeGlobalSObjectResult,
  ListItem,
  PermissionExportAnalysisJob,
  PermissionSetNoProfileRecord,
  PermissionSetWithProfileRecord,
} from '@jetstream/types';
import {
  AutoFullHeightContainer,
  Checkbox,
  ConnectedSobjectListMultiSelect,
  Grid,
  HiddenProfilesNotice,
  Icon,
  KeyboardShortcut,
  ListWithFilterMultiSelect,
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderRow,
  PageHeaderTitle,
  ProfileOrPermSetPopover,
  ProfileOrPermSetRecordType,
  Tooltip,
  ariaDisabledButtonProps,
  fireToast,
  getAriaKeyshortcuts,
  getHiddenProfileMissingHint,
  getManagedPermissionSetMissingHint,
  getModifierKey,
  useAnnouncer,
} from '@jetstream/ui';
import {
  PermissionAnalysisHistoryModal,
  RequireMetadataApiBanner,
  fromJetstreamEvents,
  fromPermissionsState,
  jobsState,
} from '@jetstream/ui-core';
import {
  applicationCookieState,
  selectSkipFrontdoorAuth,
  selectedOrgState,
  useCanAccessTool,
  useCanPerformOperation,
  useFeatureFlag,
} from '@jetstream/ui/app-state';
import { recentHistoryItemsDb } from '@jetstream/ui/db';
import { useAtom, useAtomValue } from 'jotai';
import { useResetAtom } from 'jotai/utils';
import { FunctionComponent, useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { CreatePermissionSetModal, CreatePermissionSetStartFrom } from './CreatePermissionSetModal';
import { usePermissionableSobjects } from './usePermissionableSobjects';
import { useShowManagedPermissionSets } from './useShowManagedPermissionSets';

const HEIGHT_BUFFER = 170;

/**
 * Local mirror of `isAnalysisJobActive` from `@jetstream/feature/data-analysis`. Inlined to avoid
 * a circular dependency (data-analysis imports `PermissionAnalysisHistoryModal` from this lib).
 */
function isPermissionExportJobActive(jobs: Record<string, AsyncJob<unknown>>, orgUniqueId: string): boolean {
  return Object.values(jobs).some((job) => {
    if (!job || job.type !== 'PermissionExportAnalysis') {
      return false;
    }
    const inFlight = job.status === 'pending' || job.status === 'in-progress';
    if (!inFlight) {
      return false;
    }
    const meta = job.meta as { orgUniqueId?: string } | undefined;
    return meta?.orgUniqueId === orgUniqueId;
  });
}

export type ManagePermissionsSelectionMode = 'manage' | 'permission-analysis';

export interface ManagePermissionsSelectionProps {
  /** `permission-analysis` uses the same object picker to optionally narrow ObjectPermissions / FieldPermissions export rows (via job payload `objectApiNames`). */
  selectionMode?: ManagePermissionsSelectionMode;
}

export const ManagePermissionsSelection: FunctionComponent<ManagePermissionsSelectionProps> = ({ selectionMode = 'manage' }) => {
  const navigate = useNavigate();
  const selectedOrg = useAtomValue(selectedOrgState);
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  const canDeployMetadata = useCanPerformOperation('metadata.deploy');
  const canUsePermissionAnalysis = useCanAccessTool('permission-analysis');
  const { announce, announcer } = useAnnouncer();

  const renderPopoverTrigger = (recordType: ProfileOrPermSetRecordType) => (item: ListItem) => {
    const meta = item.meta as PermissionSetWithProfileRecord | PermissionSetNoProfileRecord | undefined;
    return (
      <Grid verticalAlign="center">
        {recordType === 'PermissionSet' && isManagedPermissionSet(meta, selectedOrg.orgNamespacePrefix) && (
          <Tooltip
            content={`Provided by ${getManagedPermissionSetSource(meta)}. Salesforce does not allow these permissions to be changed, so this permission set is read-only.`}
            // The list demotes this to -1, so it is reached with the row's ArrowRight like the details button
            triggerTabIndex={0}
          >
            <Icon
              type="utility"
              icon="lock"
              className="slds-icon slds-icon-text-default slds-icon_xx-small slds-m-right_xx-small"
              omitContainer
              description="Managed, read-only"
            />
          </Tooltip>
        )}
        <ProfileOrPermSetPopover
          org={selectedOrg}
          serverUrl={serverUrl}
          skipFrontDoorAuth={skipFrontDoorAuth}
          recordId={item.id}
          buttonTitle={`View details for ${item.label}`}
          recordType={recordType}
          meta={meta}
          allowManageAssignments={recordType === 'PermissionSet' && canDeployMetadata}
        />
      </Grid>
    );
  };

  const [profiles, setProfiles] = useAtom(fromPermissionsState.profilesState);
  const [selectedProfiles, setSelectedProfiles] = useAtom(fromPermissionsState.selectedProfilesPermSetState);

  const [permissionSets, setPermissionSets] = useAtom(fromPermissionsState.permissionSetsState);
  const [managedPermissionSets, setManagedPermissionSets] = useAtom(fromPermissionsState.managedPermissionSetsState);
  const [selectedPermissionSets, setSelectedPermissionSets] = useAtom(fromPermissionsState.selectedPermissionSetsState);

  const [sobjects, setSobjects] = useAtom(fromPermissionsState.sObjectsState);
  const [selectedSObjects, setSelectedSObjects] = useAtom(fromPermissionsState.selectedSObjectsState);

  const resetFieldsByObject = useResetAtom(fromPermissionsState.fieldsByObject);
  const resetFieldsByKey = useResetAtom(fromPermissionsState.fieldsByKey);
  const resetObjectPermissionMap = useResetAtom(fromPermissionsState.objectPermissionMap);
  const resetFieldPermissionMap = useResetAtom(fromPermissionsState.fieldPermissionMap);
  const resetTabVisibilityPermissionMap = useResetAtom(fromPermissionsState.tabVisibilityPermissionMap);
  const resetSystemPermissionMap = useResetAtom(fromPermissionsState.systemPermissionMap);
  const resetSetupEntityAccessPermissionMap = useResetAtom(fromPermissionsState.setupEntityAccessPermissionMap);

  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [createPermissionSetStartFrom, setCreatePermissionSetStartFrom] = useState<CreatePermissionSetStartFrom | null>(null);

  const jobs = useAtomValue(jobsState);

  const profilesAndPermSetsData = useProfilesAndPermSets(selectedOrg, profiles, permissionSets, managedPermissionSets);
  const { showManagedPermissionSets, toggleShowManagedPermissionSets } = useShowManagedPermissionSets();

  // Objects Salesforce will not accept any permission record for (ApexClass, Attachment, ...) are excluded
  // from the picker. Objects that support only field-level security (PricebookEntry, Task, ...) are kept,
  // and the object permission table marks them read-only.
  const {
    permissionableSobjects,
    loading: permissionableSobjectsLoading,
    backgroundVersion: permissionableSobjectsVersion,
    refresh: refreshPermissionableSobjects,
  } = usePermissionableSobjects(selectedOrg);

  const sobjectFilterFn = useMemo(() => getPermissionsSobjectFilter(permissionableSobjects), [permissionableSobjects]);

  const hasSelectionsMade = useAtomValue(fromPermissionsState.hasSelectionsMade);
  const permissionListsLoaded = useAtomValue(fromPermissionsState.permissionListsLoaded);

  const visiblePermissionSets = useMemo(() => {
    if (!showManagedPermissionSets || !managedPermissionSets?.length) {
      return permissionSets;
    }
    return (permissionSets || []).concat(managedPermissionSets);
  }, [permissionSets, managedPermissionSets, showManagedPermissionSets]);

  /**
   * Hiding managed permission sets has to drop them from the selection as well - otherwise the editor would
   * build read-only columns for permission sets the user can no longer see or deselect.
   */
  function handleToggleManagedPermissionSets(visible: boolean) {
    toggleShowManagedPermissionSets(visible);
    if (!visible && managedPermissionSets?.length) {
      const managedIds = new Set(managedPermissionSets.map(({ id }) => id));
      const removedCount = selectedPermissionSets.filter((id) => managedIds.has(id)).length;
      setSelectedPermissionSets((previouslySelected) => previouslySelected.filter((id) => !managedIds.has(id)));
      if (removedCount) {
        announce(`${formatNumber(removedCount)} managed ${pluralizeFromNumber('permission set', removedCount)} removed from selection`);
      }
    }
  }

  const isAnalysis = selectionMode === 'permission-analysis';
  const selectionSetSurface = isAnalysis ? 'permission-analysis' : 'permission-manager';
  const managedPermissionSetKeys = useMemo(
    () => (managedPermissionSets || []).map((item) => getPermissionSetPortableItem(item).key),
    [managedPermissionSets],
  );
  const analysisToolsEnabled = useFeatureFlag('analysis-tools');

  const canContinueAnalysis = useMemo(() => {
    return selectedProfiles.length > 0 || selectedPermissionSets.length > 0;
  }, [selectedProfiles.length, selectedPermissionSets.length]);

  const continueEnabled = permissionListsLoaded && (isAnalysis ? canContinueAnalysis : hasSelectionsMade);

  // Run only on first render
  useEffect(() => {
    if (!profiles || !permissionSets) {
      profilesAndPermSetsData.fetchMetadata();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useNonInitialEffect(() => {
    setProfiles(profilesAndPermSetsData.profiles);
    setPermissionSets(profilesAndPermSetsData.permissionSets);
    setManagedPermissionSets(profilesAndPermSetsData.managedPermissionSets);
  }, [profilesAndPermSetsData.profiles, profilesAndPermSetsData.permissionSets, profilesAndPermSetsData.managedPermissionSets]);

  useEffect(() => {
    resetFieldsByObject();
    resetFieldsByKey();
    resetObjectPermissionMap();
    resetFieldPermissionMap();
    resetTabVisibilityPermissionMap();
    resetSystemPermissionMap();
    resetSetupEntityAccessPermissionMap();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProfiles, selectedPermissionSets, selectedSObjects]);

  /** Cloning starts from the current selection when exactly one profile or permission set is selected */
  const singleSelectedCloneSourceId =
    selectedProfiles.length + selectedPermissionSets.length === 1 ? selectedProfiles[0] || selectedPermissionSets[0] : null;

  function handleCreatePermissionSetClose(createdPermissionSetId?: string) {
    setCreatePermissionSetStartFrom(null);
    if (createdPermissionSetId) {
      setSelectedPermissionSets((previouslySelected) => [...previouslySelected, createdPermissionSetId]);
      profilesAndPermSetsData.fetchMetadata(true);
    }
  }

  function handleSobjectChange(sobjects: DescribeGlobalSObjectResult[] | null) {
    setSobjects(sobjects);
  }

  const handleContinueAnalysis = useCallback(() => {
    if (!canContinueAnalysis || !selectedOrg) {
      return;
    }
    if (isPermissionExportJobActive(jobs, selectedOrg.uniqueId)) {
      fireToast({
        message: 'A Permission Export job is already running for this org. Wait for it to finish before starting another.',
        type: 'warning',
      });
      return;
    }

    const jobHistoryKey = `aj_${crypto.randomUUID()}`;
    const meta: PermissionExportAnalysisJob = {
      jobHistoryKey,
      orgUniqueId: selectedOrg.uniqueId,
      profileIds: selectedProfiles,
      permissionSetIds: selectedPermissionSets,
      ...(selectedSObjects.length > 0 ? { objectApiNames: selectedSObjects } : {}),
    };
    const asyncJobNew: AsyncJobNew<PermissionExportAnalysisJob> = {
      type: 'PermissionExportAnalysis',
      title: `Permission Export (${formatNumber(selectedProfiles.length + selectedPermissionSets.length)} ${pluralizeFromNumber(
        'selection',
        selectedProfiles.length + selectedPermissionSets.length,
      )})`,
      org: selectedOrg,
      meta,
      viewUrl: `${APP_ROUTES.PERMISSION_ANALYSIS.ROUTE}/analysis?job=${encodeURIComponent(jobHistoryKey)}`,
    };
    fromJetstreamEvents.emit({ type: 'newJob', payload: [asyncJobNew] });
    fireToast({ message: 'Permission Export job started. Loading results…', type: 'success' });
    navigate(`analysis?job=${encodeURIComponent(jobHistoryKey)}`);
  }, [canContinueAnalysis, jobs, navigate, selectedOrg, selectedPermissionSets, selectedProfiles, selectedSObjects]);

  function handleContinue() {
    if (!sobjects || !sobjects.length) {
      return;
    }
    recentHistoryItemsDb.addItemToRecentHistoryItems(
      selectedOrg.uniqueId,
      'sobject',
      sobjects.map((row: DescribeGlobalSObjectResult) => row.name),
    );
  }

  // Cmd/Ctrl+Enter triggers the primary "Continue" action for whichever mode is active.
  usePrimaryActionShortcut(
    () => {
      if (isAnalysis) {
        handleContinueAnalysis();
        return;
      }
      handleContinue();
      navigate('editor');
    },
    { disabled: !continueEnabled },
  );

  return (
    <Page testId="manage-permissions-page">
      {announcer}
      <RequireMetadataApiBanner />
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle
            icon={{ type: 'standard', icon: 'portal' }}
            label={isAnalysis ? 'Permission Analysis' : 'Manage Permissions'}
            docsPath={isAnalysis ? APP_ROUTES.PERMISSION_ANALYSIS.DOCS : APP_ROUTES.PERMISSION_MANAGER.DOCS}
          />
          <PageHeaderActions colType="actions" buttonType="separate">
            {isAnalysis && (
              <Tooltip ariaRole="label" content="View past permission export runs for this org">
                <button
                  type="button"
                  aria-label="Export history"
                  className="slds-button slds-button_neutral collapsible-button collapsible-button-xs"
                  css={css`
                    padding: 0.5rem;
                  `}
                  disabled={!selectedOrg?.uniqueId}
                  onClick={() => setIsHistoryOpen(true)}
                >
                  <Icon type="utility" icon="date_time" className="slds-button__icon" omitContainer title="Export history" />
                </button>
              </Tooltip>
            )}
            {/* Each button must be a direct child so PageHeaderActions gives it its own control wrapper and spacing */}
            {!isAnalysis && canDeployMetadata && (
              // Not natively disabled: the lists reload after a create, and focus returns here as the modal closes
              <button
                type="button"
                className="slds-button slds-button_neutral"
                {...ariaDisabledButtonProps(!permissionListsLoaded, () => setCreatePermissionSetStartFrom('blank'))}
              >
                <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
                New Permission Set
              </button>
            )}
            {!isAnalysis && canDeployMetadata && (
              <button
                type="button"
                className="slds-button slds-button_neutral"
                aria-label="Clone permission set"
                {...ariaDisabledButtonProps(!permissionListsLoaded, () => setCreatePermissionSetStartFrom('clone'))}
              >
                <Icon type="utility" icon="copy" className="slds-button__icon slds-button__icon_left" omitContainer />
                Clone
              </button>
            )}
            {!isAnalysis && analysisToolsEnabled && canUsePermissionAnalysis && (
              <Link className="slds-button slds-button_neutral" to={APP_ROUTES.PERMISSION_ANALYSIS.ROUTE}>
                Open in Permission Analysis
              </Link>
            )}
            {continueEnabled && !isAnalysis && (
              <Tooltip
                openDelay={500}
                content={
                  <div className="slds-p-bottom_small">
                    <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
                  </div>
                }
              >
                <Link
                  className="slds-button slds-button_brand"
                  aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'enter'])}
                  to="editor"
                  onClick={handleContinue}
                >
                  Continue
                  <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
                </Link>
              </Tooltip>
            )}
            {continueEnabled && isAnalysis && (
              <Tooltip
                openDelay={500}
                content={
                  <div className="slds-p-bottom_small">
                    <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
                  </div>
                }
              >
                <button
                  type="button"
                  className="slds-button slds-button_brand"
                  aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'enter'])}
                  onClick={handleContinueAnalysis}
                >
                  Continue
                  <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
                </button>
              </Tooltip>
            )}
            {!continueEnabled && (
              <button className="slds-button slds-button_brand" disabled>
                Continue
                <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
              </button>
            )}
          </PageHeaderActions>
        </PageHeaderRow>
        <PageHeaderRow>
          <div
            className="slds-col_bump-left"
            css={css`
              min-height: 19px;
            `}
          >
            {isAnalysis && !continueEnabled && (
              <span>
                Select at least one profile or one permission set to continue. Objects are optional — use them only if you want to narrow
                object and field permission rows to specific types.
              </span>
            )}
            {!isAnalysis && !hasSelectionsMade && (
              <span>Select one or more profiles or permission sets, and the objects whose permissions you want to manage</span>
            )}
            {!isAnalysis && hasSelectionsMade && selectedSObjects.length === 0 && (
              <span className="slds-text-color_weak">
                No objects selected. You can continue to manage system permissions and custom permissions, or select objects to also manage
                object, tab and field permissions.
              </span>
            )}
            {isAnalysis && continueEnabled && selectedSObjects.length === 0 && (
              <span className="slds-text-color_weak">
                Ready to continue. Objects are optional: with none selected, the job loads all object and field permission rows for your
                chosen profiles and permission sets. Add objects in the right column to narrow that export.
              </span>
            )}
            {isAnalysis && continueEnabled && selectedSObjects.length > 0 && (
              <span className="slds-text-color_weak">
                Export limited to {formatNumber(selectedSObjects.length)} object {pluralizeIfMultiple('type', selectedSObjects)} for object
                and field permissions.
              </span>
            )}
          </div>
        </PageHeaderRow>
      </PageHeader>
      {isHistoryOpen && selectedOrg && (
        <PermissionAnalysisHistoryModal
          selectedOrg={selectedOrg}
          analysisJobType="permission_export"
          currentJobId={null}
          onClose={() => setIsHistoryOpen(false)}
          onSelectJob={(nextJobId) => {
            setIsHistoryOpen(false);
            navigate(`analysis?job=${encodeURIComponent(nextJobId)}`);
          }}
        />
      )}
      {createPermissionSetStartFrom && selectedOrg && (
        <CreatePermissionSetModal
          selectedOrg={selectedOrg}
          profiles={profiles || []}
          permissionSets={permissionSets || []}
          managedPermissionSets={managedPermissionSets || []}
          initialStartFrom={createPermissionSetStartFrom}
          initialCloneSourceId={createPermissionSetStartFrom === 'clone' ? singleSelectedCloneSourceId : null}
          onClose={handleCreatePermissionSetClose}
        />
      )}
      <AutoFullHeightContainer
        bottomBuffer={10}
        className="slds-p-horizontal_x-small slds-scrollable_none"
        bufferIfNotRendered={HEIGHT_BUFFER}
      >
        <Split
          sizes={[33, 33, 33]}
          minSize={[300, 300, 300]}
          gutterSize={sobjects?.length ? 10 : 0}
          className="slds-gutters"
          css={css`
            display: flex;
            flex-direction: row;
          `}
        >
          <div className="slds-p-horizontal_x-small">
            <ListWithFilterMultiSelect
              labels={{
                listHeading: 'Profiles',
                filter: 'Filter Profiles',
                descriptorSingular: 'profile',
                descriptorPlural: 'profiles',
              }}
              items={profiles}
              selectedItems={selectedProfiles}
              allowRefresh
              lastRefreshed={profilesAndPermSetsData.lastRefreshed}
              loading={profilesAndPermSetsData.loading}
              isReloading={profilesAndPermSetsData.isReloading}
              hasError={profilesAndPermSetsData.hasError}
              itemTrailingRenderer={renderPopoverTrigger('Profile')}
              selectionSets={{
                itemType: 'profile',
                surface: selectionSetSurface,
                org: selectedOrg,
                getPortableItem: getProfilePortableItem,
                getMissingItemHint: (missing) => getHiddenProfileMissingHint(missing, profilesAndPermSetsData.hiddenProfileCount),
              }}
              headerContent={
                <HiddenProfilesNotice
                  className="slds-m-vertical_xx-small"
                  hiddenProfileCount={profilesAndPermSetsData.hiddenProfileCount}
                />
              }
              onSelected={setSelectedProfiles}
              errorReattempt={profilesAndPermSetsData.fetchMetadata}
              onRefresh={() => profilesAndPermSetsData.fetchMetadata(true)}
            />
          </div>
          <div className="slds-p-horizontal_x-small">
            <ListWithFilterMultiSelect
              labels={{
                listHeading: 'Permission Sets',
                filter: 'Filter Permission Sets',
                descriptorSingular: 'permission set',
                descriptorPlural: 'permission sets',
              }}
              items={visiblePermissionSets}
              allowRefresh
              lastRefreshed={profilesAndPermSetsData.lastRefreshed}
              selectedItems={selectedPermissionSets}
              loading={profilesAndPermSetsData.loading}
              isReloading={profilesAndPermSetsData.isReloading}
              hasError={profilesAndPermSetsData.hasError}
              itemTrailingRenderer={renderPopoverTrigger('PermissionSet')}
              selectionSets={{
                itemType: 'permissionSet',
                surface: selectionSetSurface,
                org: selectedOrg,
                getPortableItem: getPermissionSetPortableItem,
                getMissingItemHint: (missing) => getManagedPermissionSetMissingHint(missing, managedPermissionSetKeys),
              }}
              headerContent={
                !!managedPermissionSets?.length && (
                  <div className="slds-text-body_small slds-text-color_weak slds-p-left--xx-small">
                    <Checkbox
                      id="show-managed-permission-sets"
                      checked={showManagedPermissionSets}
                      label={`Show managed permission sets (${formatNumber(managedPermissionSets.length)})`}
                      onChange={handleToggleManagedPermissionSets}
                    />
                  </div>
                )
              }
              onSelected={setSelectedPermissionSets}
              errorReattempt={profilesAndPermSetsData.fetchMetadata}
              onRefresh={() => profilesAndPermSetsData.fetchMetadata(true)}
            />
          </div>
          <div className="slds-p-horizontal_x-small">
            <ConnectedSobjectListMultiSelect
              selectedOrg={selectedOrg}
              sobjects={sobjects}
              selectedSObjects={selectedSObjects}
              recentItemsEnabled
              recentItemsKey="sobject"
              filterFn={sobjectFilterFn}
              filterReady={!permissionableSobjectsLoading}
              filterVersion={permissionableSobjectsVersion}
              selectionSetSurface={selectionSetSurface}
              onSobjects={handleSobjectChange}
              onSelectedSObjects={setSelectedSObjects}
              onRefresh={refreshPermissionableSobjects}
            />
          </div>
        </Split>
      </AutoFullHeightContainer>
    </Page>
  );
};

export default ManagePermissionsSelection;
