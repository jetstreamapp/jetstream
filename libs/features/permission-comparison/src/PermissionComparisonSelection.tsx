import { css } from '@emotion/react';
import { getPermissionsSobjectFilter } from '@jetstream/feature/analysis-shared';
import { usePermissionableSobjects } from '@jetstream/feature/manage-permissions';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import {
  formatNumber,
  getManagedPermissionSetSource,
  getOrgType,
  getPermissionSetPortableItem,
  getProfilePortableItem,
  usePrimaryActionShortcut,
  useProfilesAndPermSets,
} from '@jetstream/shared/ui-utils';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import { SplitWrapper as Split } from '@jetstream/splitjs';
import type {
  DescribeGlobalSObjectResult,
  ListItem,
  PermissionSetNoProfileRecord,
  PermissionSetRecord,
  PermissionSetWithProfileRecord,
  SalesforceOrgUi,
} from '@jetstream/types';
import {
  AutoFullHeightContainer,
  Badge,
  Checkbox,
  ConnectedSobjectListMultiSelect,
  EmptyState,
  getHiddenProfileMissingHint,
  getManagedPermissionSetMissingHint,
  getModifierKey,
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
  ResearchIllustration,
  ScopedNotification,
  Tooltip,
} from '@jetstream/ui';
import { GroupScopedOrgsCombobox, OrgLabelBadge } from '@jetstream/ui-core';
import {
  applicationCookieState,
  salesforceOrgsOmitSelectedState,
  selectedOrgIdState,
  selectedOrgState,
  selectSkipFrontdoorAuth,
  useOperationAccess,
} from '@jetstream/ui/app-state';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useResetAtom } from 'jotai/utils';
import { FunctionComponent, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import * as fromPermissionComparisonState from './permission-comparison.state';
import { PermissionComparisonUnmatchedModal } from './PermissionComparisonUnmatchedModal';
import { canCreateInTarget } from './utils/create-missing-permission-sets';
import { matchPermissionSets } from './utils/match-permission-sets';
import {
  hasCategoryLimitedByObject,
  PERMISSION_DIFFERENCE_CATEGORIES,
  PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS,
  PermissionDifferenceCategory,
  PermissionSetMatch,
  PermissionSetMatchResult,
} from './utils/permission-comparison-types';

const HEIGHT_BUFFER = 170;

function getListItemRecords<RecordType extends PermissionSetRecord>(
  items: ListItem<string, RecordType>[] | null | undefined,
): PermissionSetRecord[] {
  return (items || []).flatMap(({ meta }) => (meta ? [meta] : []));
}

function getMatchListItem(match: PermissionSetMatch): ListItem<string, PermissionSetMatch> {
  const { key, label, name, type, target, targetReadOnlyReason, targetSystemPermissionsReadOnlyReason } = match;
  let secondaryLabel = name;
  if (type === 'Profile') {
    secondaryLabel = targetSystemPermissionsReadOnlyReason ? 'Standard Profile • System permissions cannot be changed' : 'Custom Profile';
  } else if (targetReadOnlyReason) {
    secondaryLabel = `${name} • Provided by ${getManagedPermissionSetSource(target)}, cannot be changed`;
  }
  return { id: key, label, secondaryLabel, value: key, meta: match };
}

/** Saved selections identify profiles and permission sets the same way in every tool, so they can be shared between them */
function getMatchPortableItem({ label, meta: match }: ListItem<string, PermissionSetMatch>) {
  const getPortableItem = match?.type === 'Profile' ? getProfilePortableItem : getPermissionSetPortableItem;
  // The record of a match has the shape for its type, which the union of both cannot express
  return getPortableItem({ id: match?.source.Id || '', label, value: match?.source.Id || '', meta: match?.source as never });
}

/** From this many on, comparing the fields of every object is likely to take minutes */
const SLOW_COMPARISON_MATCH_COUNT = 10;
const MAX_LISTED_MISSING_OBJECTS = 5;

function getMissingObjectsLabel(names: string[]): string {
  const listedNames = names.slice(0, MAX_LISTED_MISSING_OBJECTS).join(', ');
  const remainingCount = names.length - MAX_LISTED_MISSING_OBJECTS;
  return remainingCount > 0 ? `${listedNames} and ${formatNumber(remainingCount)} more` : listedNames;
}

interface UnmatchedSummary {
  count: number;
  /** Some of them are permission sets that can be created in the target */
  canCreate: boolean;
  openModal: () => void;
}

interface ReadyComparison {
  matches: PermissionSetMatch[];
  unmatched: Pick<PermissionSetMatchResult, 'sourceOnly' | 'targetOnly' | 'ambiguous'>;
}

interface PermissionComparisonListsStatus {
  /** null while nothing is selected, or while the lists cannot be relied on */
  comparison: ReadyComparison | null;
  /** Why there is nothing to compare yet */
  message: string | null;
}

interface PermissionComparisonListsProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  unmatchedVisible: boolean;
  /** False when none of the chosen permission types can be limited to objects */
  showObjects: boolean;
  onStatusChange: (status: PermissionComparisonListsStatus | null) => void;
  onUnmatchedChange: (summary: UnmatchedSummary | null) => void;
}

/**
 * Loads the profiles and permission sets of both orgs and lists the ones that exist in both.
 * Rendered with the target org as its `key`, so switching the target starts from a clean load.
 */
const PermissionComparisonLists: FunctionComponent<PermissionComparisonListsProps> = ({
  sourceOrg,
  targetOrg,
  unmatchedVisible,
  showObjects,
  onStatusChange,
  onUnmatchedChange,
}) => {
  const sourceData = useProfilesAndPermSets(sourceOrg);
  const targetData = useProfilesAndPermSets(targetOrg);

  const [selectedProfileKeys, setSelectedProfileKeys] = useAtom(fromPermissionComparisonState.selectedProfileKeysState);
  const [selectedPermissionSetKeys, setSelectedPermissionSetKeys] = useAtom(fromPermissionComparisonState.selectedPermissionSetKeysState);
  const [sobjects, setSobjects] = useAtom(fromPermissionComparisonState.sobjectsState);
  const setSelectedSObjects = useSetAtom(fromPermissionComparisonState.selectedSObjectsState);
  const { available: availableSObjects, missing: missingSObjects } = useAtomValue(fromPermissionComparisonState.sobjectScopeState);
  /** Names in the list that was loaded last, which can be newer than what was rendered */
  const loadedSObjectNames = useRef<ReadonlySet<string>>(new Set((sobjects || []).map(({ name }) => name)));

  const [includeManaged, setIncludeManaged] = useAtom(fromPermissionComparisonState.includeManagedPermissionSetsState);
  const [unmatchedModalOpen, setUnmatchedModalOpen] = useState(false);
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);

  const {
    permissionableSobjects,
    loading: permissionableSobjectsLoading,
    backgroundVersion: permissionableSobjectsVersion,
    refresh: refreshPermissionableSobjects,
  } = usePermissionableSobjects(sourceOrg);
  const sobjectFilterFn = useMemo(() => getPermissionsSobjectFilter(permissionableSobjects), [permissionableSobjects]);

  const listsLoaded = !!sourceData.profiles && !!sourceData.permissionSets && !!targetData.profiles && !!targetData.permissionSets;
  const loading = !listsLoaded && !sourceData.hasError && !targetData.hasError;
  const hasError = sourceData.hasError || targetData.hasError;
  const isReloading = sourceData.isReloading || targetData.isReloading;

  const matchResult = useMemo(() => {
    if (!listsLoaded) {
      return null;
    }
    return matchPermissionSets(
      [
        ...getListItemRecords(sourceData.profiles),
        ...getListItemRecords(sourceData.permissionSets),
        ...getListItemRecords(sourceData.managedPermissionSets),
      ],
      [
        ...getListItemRecords(targetData.profiles),
        ...getListItemRecords(targetData.permissionSets),
        ...getListItemRecords(targetData.managedPermissionSets),
      ],
      targetOrg.orgNamespacePrefix,
    );
  }, [
    listsLoaded,
    sourceData.profiles,
    sourceData.permissionSets,
    sourceData.managedPermissionSets,
    targetData.profiles,
    targetData.permissionSets,
    targetData.managedPermissionSets,
    targetOrg.orgNamespacePrefix,
  ]);

  const { profileItems, permissionSetItems, managedCount, managedPortableKeys } = useMemo(() => {
    const selectedKeys = new Set(selectedPermissionSetKeys);
    const matched = matchResult?.matched || [];
    const permissionSetMatches = matched.filter(({ type }) => type === 'PermissionSet');
    const managedMatches = permissionSetMatches.filter(({ targetReadOnlyReason }) => !!targetReadOnlyReason);
    return {
      profileItems: matchResult ? matched.filter(({ type }) => type === 'Profile').map(getMatchListItem) : null,
      permissionSetItems: matchResult
        ? permissionSetMatches
            // A selected one is always listed, otherwise it would be compared without any way to notice or deselect it
            .filter(({ key, targetReadOnlyReason }) => includeManaged || !targetReadOnlyReason || selectedKeys.has(key))
            .map(getMatchListItem)
        : null,
      managedCount: managedMatches.length,
      managedPortableKeys: managedMatches.map((match) => getMatchPortableItem(getMatchListItem(match)).key),
    };
  }, [matchResult, includeManaged, selectedPermissionSetKeys]);

  const status = useMemo((): PermissionComparisonListsStatus => {
    if (hasError) {
      return { comparison: null, message: null };
    }
    if (!matchResult || isReloading) {
      return {
        comparison: null,
        message: isReloading ? 'Refreshing profiles and permission sets…' : 'Loading profiles and permission sets…',
      };
    }
    const { matched, sourceOnly, targetOnly, ambiguous } = matchResult;
    if (!matched.length) {
      return { comparison: null, message: 'No profiles or permission sets have the same name in both orgs' };
    }
    const selectedKeys = new Set([...selectedProfileKeys, ...selectedPermissionSetKeys]);
    const matches = matched.filter(({ key }) => selectedKeys.has(key));
    return matches.length
      ? { comparison: { matches, unmatched: { sourceOnly, targetOnly, ambiguous } }, message: null }
      : { comparison: null, message: 'Select one or more profiles or permission sets to compare' };
  }, [matchResult, hasError, isReloading, selectedProfileKeys, selectedPermissionSetKeys]);

  // The compare button lives in the page header, which the parent owns
  useEffect(() => {
    onStatusChange(status);
  }, [onStatusChange, status]);

  useEffect(() => {
    return () => onStatusChange(null);
  }, [onStatusChange]);

  function handleToggleManaged(visible: boolean) {
    setIncludeManaged(visible);
    if (!visible && matchResult) {
      const managedKeys = new Set(matchResult.matched.filter(({ targetReadOnlyReason }) => !!targetReadOnlyReason).map(({ key }) => key));
      setSelectedPermissionSetKeys((previouslySelected) => previouslySelected.filter((key) => !managedKeys.has(key)));
    }
  }

  function handleRefresh() {
    sourceData.fetchMetadata(true);
    targetData.fetchMetadata(true);
  }

  /**
   * The object list is reloaded by `ConnectedSobjectListMultiSelect` before this fires, so it used the previous
   * allow-list. Clearing the objects lets it reload once the refreshed allow-list settles.
   */
  function handleSobjectRefresh() {
    setSobjects(null);
    refreshPermissionableSobjects();
  }

  function handleSobjectsLoaded(nextSobjects: DescribeGlobalSObjectResult[] | null) {
    loadedSObjectNames.current = new Set((nextSobjects || []).map(({ name }) => name));
    setSobjects(nextSobjects);
  }

  /** The list deselects what a reload did not return. Only what is listed can be deselected by the user, so the rest is kept. */
  function handleSelectedSObjectsChange(nextSelected: string[]) {
    setSelectedSObjects((previouslySelected) =>
      Array.from(new Set([...nextSelected, ...previouslySelected.filter((name) => !loadedSObjectNames.current.has(name))])),
    );
  }

  function handlePermissionSetsCreated(keys: string[]) {
    setSelectedPermissionSetKeys((previouslySelected) => Array.from(new Set([...previouslySelected, ...keys])));
    targetData.fetchMetadata(true);
  }

  /** Details come from the source org, the one selected in the header */
  const renderDetailsPopover = ({ meta: match }: ListItem<string, PermissionSetMatch>) => {
    if (!match) {
      return null;
    }
    return (
      <ProfileOrPermSetPopover
        org={sourceOrg}
        serverUrl={serverUrl}
        skipFrontDoorAuth={skipFrontDoorAuth}
        recordId={match.source.Id}
        recordType={match.type}
        meta={match.source as PermissionSetWithProfileRecord | PermissionSetNoProfileRecord}
        buttonTitle={`View details from ${sourceOrg.label}`}
      />
    );
  };

  const unmatchedCount = matchResult ? matchResult.sourceOnly.length + matchResult.targetOnly.length + matchResult.ambiguous.length : 0;
  const canCreateUnmatched = !!matchResult?.sourceOnly.some(canCreateInTarget);
  const hiddenProfileCount = sourceData.hiddenProfileCount + targetData.hiddenProfileCount;
  const failedOrgLabels = [sourceData.hasError ? sourceOrg.label : null, targetData.hasError ? targetOrg.label : null].filter(Boolean);
  const hasNoMatches = !!matchResult && !isReloading && matchResult.matched.length === 0;
  const hasMissingObjects = showObjects && missingSObjects.length > 0;
  const topBannerKey = [
    targetOrg.uniqueId,
    unmatchedVisible,
    failedOrgLabels.length > 0,
    hasNoMatches,
    hasMissingObjects,
    availableSObjects.length > 0,
  ].join('-');

  useEffect(() => {
    onUnmatchedChange(
      unmatchedCount > 0 ? { count: unmatchedCount, canCreate: canCreateUnmatched, openModal: () => setUnmatchedModalOpen(true) } : null,
    );
  }, [onUnmatchedChange, unmatchedCount, canCreateUnmatched]);

  useEffect(() => {
    return () => onUnmatchedChange(null);
  }, [onUnmatchedChange]);

  const innerListAutoFillProps = useMemo(() => ({ delayForSecondTopCalc: true, recalculateKey: topBannerKey }), [topBannerKey]);

  return (
    <>
      {unmatchedModalOpen && matchResult && (
        <PermissionComparisonUnmatchedModal
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          unmatched={matchResult}
          hasHiddenProfiles={hiddenProfileCount > 0}
          onCreated={handlePermissionSetsCreated}
          onClose={() => setUnmatchedModalOpen(false)}
        />
      )}
      {failedOrgLabels.length > 0 && (
        <div className="slds-p-horizontal_small slds-p-bottom_x-small">
          <ScopedNotification theme="error">
            Unable to load profiles and permission sets from {failedOrgLabels.join(' and ')}.
            <button type="button" className="slds-button slds-m-left_x-small" onClick={handleRefresh}>
              Try Again
            </button>
          </ScopedNotification>
        </div>
      )}
      {hasNoMatches && (
        <div className="slds-p-horizontal_small slds-p-bottom_x-small">
          <ScopedNotification theme="info">
            No profiles or permission sets have the same name in both orgs.
            {canCreateUnmatched && ' Choose "View or create" to create the missing permission sets in the target org.'}
          </ScopedNotification>
        </div>
      )}
      {hasMissingObjects && (
        <div
          className="slds-p-horizontal_small slds-p-bottom_x-small"
          css={css`
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 0.5rem;
          `}
        >
          <ScopedNotification theme="warning">
            {sourceOrg.label} does not have {missingSObjects.length === 1 ? 'an object' : 'some objects'} you selected:{' '}
            {getMissingObjectsLabel(missingSObjects)}.{' '}
            {availableSObjects.length
              ? `Only the other selected ${pluralizeFromNumber('object', availableSObjects.length)} will be compared.`
              : 'Select another object, or compare all of them.'}
          </ScopedNotification>
          <button type="button" className="slds-button slds-button_neutral" onClick={() => setSelectedSObjects(availableSObjects)}>
            {availableSObjects.length ? 'Dismiss' : 'Compare All Objects'}
          </button>
        </div>
      )}
      <AutoFullHeightContainer
        bottomBuffer={10}
        className="slds-p-horizontal_x-small slds-scrollable_none"
        bufferIfNotRendered={HEIGHT_BUFFER}
        delayForSecondTopCalc
        recalculateKey={topBannerKey}
      >
        <Split
          // The split is only set up again for the number of lists when it is a new one
          key={showObjects ? 'with-objects' : 'without-objects'}
          sizes={showObjects ? [33, 33, 33] : [50, 50]}
          minSize={showObjects ? [300, 300, 300] : [300, 300]}
          gutterSize={10}
          className="slds-gutters"
          css={css`
            display: flex;
            flex-direction: row;
          `}
        >
          <div className="slds-p-horizontal_x-small">
            <ListWithFilterMultiSelect
              labels={{
                listHeading: 'Profiles in Both Orgs',
                filter: 'Filter Profiles',
                descriptorSingular: 'profile',
                descriptorPlural: 'profiles',
              }}
              items={profileItems}
              selectedItems={selectedProfileKeys}
              allowRefresh
              lastRefreshed={sourceData.lastRefreshed}
              loading={loading}
              isReloading={isReloading}
              hasError={hasError}
              autoFillContainerProps={innerListAutoFillProps}
              itemTrailingRenderer={renderDetailsPopover}
              headerContent={<HiddenProfilesNotice className="slds-m-vertical_xx-small" hiddenProfileCount={hiddenProfileCount} />}
              selectionSets={{
                itemType: 'profile',
                surface: 'permission-comparison',
                org: sourceOrg,
                getPortableItem: getMatchPortableItem,
                getMissingItemHint: (missing) => getHiddenProfileMissingHint(missing, hiddenProfileCount),
              }}
              onSelected={setSelectedProfileKeys}
              errorReattempt={handleRefresh}
              onRefresh={handleRefresh}
            />
          </div>
          <div className="slds-p-horizontal_x-small">
            <ListWithFilterMultiSelect
              labels={{
                listHeading: 'Permission Sets in Both Orgs',
                filter: 'Filter Permission Sets',
                descriptorSingular: 'permission set',
                descriptorPlural: 'permission sets',
              }}
              items={permissionSetItems}
              selectedItems={selectedPermissionSetKeys}
              allowRefresh
              lastRefreshed={sourceData.lastRefreshed}
              loading={loading}
              isReloading={isReloading}
              hasError={hasError}
              autoFillContainerProps={innerListAutoFillProps}
              itemTrailingRenderer={renderDetailsPopover}
              headerContent={
                managedCount > 0 && (
                  <div className="slds-text-body_small slds-text-color_weak slds-p-left--xx-small">
                    <Checkbox
                      id="permission-comparison-include-managed"
                      checked={includeManaged}
                      label={`Show managed permission sets (${formatNumber(managedCount)})`}
                      onChange={handleToggleManaged}
                    />
                  </div>
                )
              }
              selectionSets={{
                itemType: 'permissionSet',
                surface: 'permission-comparison',
                org: sourceOrg,
                getPortableItem: getMatchPortableItem,
                getMissingItemHint: (missing) => getManagedPermissionSetMissingHint(missing, managedPortableKeys),
              }}
              onSelected={setSelectedPermissionSetKeys}
              errorReattempt={handleRefresh}
              onRefresh={handleRefresh}
            />
          </div>
          {showObjects && (
            <div className="slds-p-horizontal_x-small">
              <ConnectedSobjectListMultiSelect
                label="Objects (Optional)"
                selectedOrg={sourceOrg}
                sobjects={sobjects}
                selectedSObjects={availableSObjects}
                recentItemsEnabled
                recentItemsKey="sobject"
                filterFn={sobjectFilterFn}
                filterReady={!permissionableSobjectsLoading}
                filterVersion={permissionableSobjectsVersion}
                selectionSetSurface="permission-comparison"
                autoFillContainerProps={innerListAutoFillProps}
                onSobjects={handleSobjectsLoaded}
                onSelectedSObjects={handleSelectedSObjectsChange}
                onRefresh={handleSobjectRefresh}
              />
            </div>
          )}
        </Split>
      </AutoFullHeightContainer>
    </>
  );
};

export const PermissionComparisonSelection: FunctionComponent = () => {
  const navigate = useNavigate();
  const sourceOrg = useAtomValue(selectedOrgState);
  const allOtherOrgs = useAtomValue(salesforceOrgsOmitSelectedState);
  const setSelectedOrgId = useSetAtom(selectedOrgIdState);
  const [targetOrgId, setTargetOrgId] = useAtom(fromPermissionComparisonState.targetOrgIdState);
  const setSelectedProfileKeys = useSetAtom(fromPermissionComparisonState.selectedProfileKeysState);
  const setSelectedPermissionSetKeys = useSetAtom(fromPermissionComparisonState.selectedPermissionSetKeysState);
  const resetIncludeManaged = useResetAtom(fromPermissionComparisonState.includeManagedPermissionSetsState);
  const setComparisonRequest = useSetAtom(fromPermissionComparisonState.comparisonRequestState);
  const setSelectionSourceOrgId = useSetAtom(fromPermissionComparisonState.selectionSourceOrgIdState);
  const resetSobjects = useResetAtom(fromPermissionComparisonState.sobjectsState);
  const [comparedCategories, setComparedCategories] = useAtom(fromPermissionComparisonState.comparedCategoriesState);
  const sobjectScope = useAtomValue(fromPermissionComparisonState.sobjectScopeState);
  const connectAccess = useOperationAccess('orgs.connect');
  const [listsStatus, setListsStatus] = useState<PermissionComparisonListsStatus | null>(null);
  const readyComparison = listsStatus?.comparison || null;
  const [unmatchedSummary, setUnmatchedSummary] = useState<UnmatchedSummary | null>(null);

  // The same org can be connected more than once with different users, and comparing it with itself shows nothing
  const otherOrgs = useMemo(
    () => allOtherOrgs.filter(({ organizationId }) => organizationId !== sourceOrg.organizationId),
    [allOtherOrgs, sourceOrg.organizationId],
  );
  const targetOrg = useMemo(() => otherOrgs.find(({ uniqueId }) => uniqueId === targetOrgId) || null, [otherOrgs, targetOrgId]);
  const targetOrgType = getOrgType(targetOrg);
  const isObjectScopeUsed = hasCategoryLimitedByObject(comparedCategories);
  const canContinue =
    !!targetOrg &&
    !targetOrg.connectionError &&
    !!readyComparison &&
    comparedCategories.length > 0 &&
    !(isObjectScopeUsed && sobjectScope.isUnresolved);
  const isSlowComparison =
    comparedCategories.includes('field') &&
    sobjectScope.available.length === 0 &&
    (readyComparison?.matches.length || 0) >= SLOW_COMPARISON_MATCH_COUNT;

  /** What is still needed before comparing, or what the comparison is limited to */
  function getHeaderMessage(): string | null {
    if (otherOrgs.length === 0) {
      return connectAccess.allowed ? `Connect a second Salesforce org to compare permissions with ${sourceOrg.label}` : null;
    }
    if (!targetOrg) {
      return `Choose the org to compare ${sourceOrg.label} with`;
    }
    if (targetOrg.connectionError) {
      return `Reconnect ${targetOrg.label} to compare permissions`;
    }
    if (!readyComparison) {
      return listsStatus?.message || null;
    }
    if (comparedCategories.length === 0) {
      return 'Choose at least one type of permission to compare';
    }
    if (!isObjectScopeUsed) {
      return null;
    }
    if (sobjectScope.isUnresolved) {
      return sobjectScope.missing.length ? 'Select an object, or choose to compare all objects' : 'Loading objects…';
    }
    if (sobjectScope.available.length) {
      const objectCount = sobjectScope.available.length;
      return `Object, field and tab permissions are limited to ${formatNumber(objectCount)} ${pluralizeFromNumber('object', objectCount)}`;
    }
    return isSlowComparison
      ? 'Comparing the fields of all objects can take a few minutes. Select objects to speed it up.'
      : 'All objects are compared. Select objects to limit which object, field and tab permissions are compared.';
  }

  function handleTargetOrgChange(org: SalesforceOrgUi) {
    if (org.uniqueId === targetOrgId) {
      return;
    }
    // Matches are specific to a pair of orgs
    setSelectedProfileKeys([]);
    setSelectedPermissionSetKeys([]);
    resetIncludeManaged();
    setListsStatus(null);
    setTargetOrgId(org.uniqueId);
  }

  /** Profiles and permission sets are identified by name, so the selection means the same thing the other way around */
  function handleSwapOrgs() {
    if (!targetOrg) {
      return;
    }
    // Recorded as the org the selection was made for, otherwise the change of org would clear it
    setSelectionSourceOrgId(targetOrg.uniqueId);
    setTargetOrgId(sourceOrg.uniqueId);
    setSelectedOrgId(targetOrg.uniqueId);
    setListsStatus(null);
    resetSobjects();
  }

  function handleCategoryToggle(category: PermissionDifferenceCategory, checked: boolean) {
    setComparedCategories((previousCategories) =>
      PERMISSION_DIFFERENCE_CATEGORIES.filter((item) => (item === category ? checked : previousCategories.includes(item))),
    );
  }

  function handleContinue() {
    if (!canContinue || !readyComparison || !targetOrg) {
      return;
    }
    setComparisonRequest({
      sourceOrgId: sourceOrg.uniqueId,
      targetOrgId: targetOrg.uniqueId,
      ...readyComparison,
      sobjects: isObjectScopeUsed ? sobjectScope.available : [],
      categories: comparedCategories,
    });
    navigate('results');
  }

  usePrimaryActionShortcut(handleContinue, { disabled: !canContinue });

  return (
    <Page testId="permission-comparison-page">
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle
            icon={{ type: 'standard', icon: 'portal' }}
            label="Compare Permissions"
            docsPath={APP_ROUTES.PERMISSION_COMPARISON.DOCS}
          />
          <PageHeaderActions colType="actions" buttonType="separate">
            <Tooltip
              openDelay={500}
              content={
                canContinue ? (
                  <div className="slds-p-bottom_small">
                    <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
                  </div>
                ) : null
              }
            >
              <button type="button" className="slds-button slds-button_brand" disabled={!canContinue} onClick={handleContinue}>
                Compare
                <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
              </button>
            </Tooltip>
          </PageHeaderActions>
        </PageHeaderRow>
        <PageHeaderRow>
          <div
            className="slds-col_bump-left"
            css={css`
              min-height: 19px;
            `}
          >
            <span className={canContinue ? 'slds-text-color_weak' : undefined}>{getHeaderMessage()}</span>
          </div>
        </PageHeaderRow>
      </PageHeader>
      {otherOrgs.length === 0 ? (
        <EmptyState
          headline="Connect another org to compare"
          subHeading={
            connectAccess.allowed
              ? 'Compare Permissions requires two different Salesforce orgs. Add another org from the org dropdown at the top of the page.'
              : `Compare Permissions requires two different Salesforce orgs. ${connectAccess.deniedReason}`
          }
          illustration={<ResearchIllustration />}
        />
      ) : (
        <>
          <div
            className="slds-p-horizontal_small slds-p-vertical_x-small"
            css={css`
              display: flex;
              flex-wrap: wrap;
              align-items: center;
              justify-content: space-between;
              gap: 0.5rem 1rem;
            `}
          >
            <div
              css={css`
                display: grid;
                grid-template-columns: auto auto minmax(0, 24rem) auto;
                column-gap: 0.75rem;
                row-gap: 0.125rem;
                align-items: start;
                max-width: 100%;
              `}
            >
              <div
                className="slds-form-element__label"
                css={css`
                  grid-column: 1;
                  grid-row: 1;
                  padding: 0;
                  margin: 0;
                `}
              >
                <span title="The org selected in the page header. Change it there, or swap the two orgs.">Source Org</span>
              </div>
              <div
                className="slds-form-element__label"
                aria-hidden="true"
                css={css`
                  grid-column: 3;
                  grid-row: 1;
                  padding: 0;
                  margin: 0;
                `}
              >
                Target Org
              </div>
              <div
                css={css`
                  grid-column: 1;
                  grid-row: 2;
                  min-height: 2rem;
                  display: flex;
                  align-items: center;
                  max-width: 24rem;
                `}
              >
                <OrgLabelBadge org={sourceOrg} className="slds-m-left_none" />
              </div>
              <div
                css={css`
                  grid-column: 2;
                  grid-row: 2;
                  height: 2rem;
                  display: flex;
                  align-items: center;
                `}
              >
                <button
                  type="button"
                  className="slds-button slds-button_icon slds-button_icon-border-filled"
                  title="Swap source and target. This also changes the org selected in the page header."
                  disabled={!targetOrg}
                  onClick={handleSwapOrgs}
                >
                  <Icon type="utility" icon="sync" className="slds-button__icon" omitContainer description="Swap source and target" />
                </button>
              </div>
              <div
                css={css`
                  grid-column: 3;
                  grid-row: 2;
                  width: 24rem;
                  max-width: 100%;
                `}
              >
                <GroupScopedOrgsCombobox
                  label="Target Org"
                  hideLabel
                  placeholder="Select an org"
                  orgs={otherOrgs}
                  selectedOrg={targetOrg}
                  minWidth={0}
                  onSelected={handleTargetOrgChange}
                />
              </div>
              {targetOrgType === 'Production' && (
                <div
                  css={css`
                    grid-column: 4;
                    grid-row: 2;
                    height: 2rem;
                    display: flex;
                    align-items: center;
                  `}
                >
                  <Badge type="warning">Production</Badge>
                </div>
              )}
            </div>
            {unmatchedSummary && (
              <div
                className="slds-text-body_small slds-text-color_weak"
                css={css`
                  display: flex;
                  align-items: center;
                  flex-wrap: wrap;
                `}
              >
                <Icon
                  type="utility"
                  icon="info"
                  className="slds-icon slds-icon-text-default slds-icon_xx-small slds-m-right_xx-small"
                  omitContainer
                />
                <span>{formatNumber(unmatchedSummary.count)} only in one org</span>
                <button type="button" className="slds-button slds-m-left_x-small" onClick={unmatchedSummary.openModal}>
                  {unmatchedSummary.canCreate ? 'View or create' : 'View'}
                </button>
              </div>
            )}
          </div>
          {targetOrg && (
            <p className="slds-p-horizontal_small slds-p-bottom_x-small slds-text-color_weak">
              Differences can be applied to make <strong>{targetOrg.label}</strong> match <strong>{sourceOrg.label}</strong>. Nothing is
              changed until you review and apply them.
            </p>
          )}
          <fieldset
            className="slds-p-horizontal_small slds-p-bottom_x-small"
            css={css`
              display: flex;
              flex-wrap: wrap;
              align-items: center;
              gap: 0.25rem 1rem;
            `}
          >
            <legend className="slds-assistive-text">Permissions to compare</legend>
            <span className="slds-form-element__label slds-m-around_none" aria-hidden="true">
              Include
            </span>
            {PERMISSION_DIFFERENCE_CATEGORIES.map((category) => (
              <Checkbox
                key={category}
                id={`permission-comparison-include-${category}`}
                checked={comparedCategories.includes(category)}
                label={PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS[category]}
                onChange={(checked) => handleCategoryToggle(category, checked)}
              />
            ))}
          </fieldset>
          {!targetOrg && (
            <EmptyState
              headline="Select a target org"
              subHeading="Profiles and permission sets are matched by name between the two orgs. Differences can be applied to the target org."
              illustration={<ResearchIllustration />}
            />
          )}
          {!!targetOrg?.connectionError && (
            <div className="slds-p-horizontal_small slds-p-bottom_x-small">
              <ScopedNotification theme="error">
                The connection to the target org ({targetOrg.label}) has expired. Reconnect it to compare permissions.
              </ScopedNotification>
            </div>
          )}
          {targetOrg && !targetOrg.connectionError && (
            <PermissionComparisonLists
              key={`${sourceOrg.uniqueId}-${targetOrg.uniqueId}`}
              sourceOrg={sourceOrg}
              targetOrg={targetOrg}
              unmatchedVisible={!!unmatchedSummary}
              showObjects={isObjectScopeUsed}
              onStatusChange={setListsStatus}
              onUnmatchedChange={setUnmatchedSummary}
            />
          )}
        </>
      )}
    </Page>
  );
};

export default PermissionComparisonSelection;
