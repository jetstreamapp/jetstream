import { css } from '@emotion/react';
import { getPermissionsSobjectFilter } from '@jetstream/feature/analysis-shared';
import { usePermissionableSobjects } from '@jetstream/feature/manage-permissions';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { formatNumber, getOrgType, usePrimaryActionShortcut, useProfilesAndPermSets } from '@jetstream/shared/ui-utils';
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
import { GroupScopedOrgsCombobox, OrgLabelBadge, RequireMetadataApiBanner } from '@jetstream/ui-core';
import {
  applicationCookieState,
  salesforceOrgsOmitSelectedState,
  selectedOrgState,
  selectSkipFrontdoorAuth,
} from '@jetstream/ui/app-state';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useResetAtom } from 'jotai/utils';
import { FunctionComponent, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import * as fromPermissionComparisonState from './permission-comparison.state';
import { PermissionComparisonUnmatchedModal } from './PermissionComparisonUnmatchedModal';
import { matchPermissionSets } from './utils/match-permission-sets';
import type { PermissionSetMatch } from './utils/permission-comparison-types';

const HEIGHT_BUFFER = 170;

function getListItemRecords<RecordType extends PermissionSetRecord>(
  items: ListItem<string, RecordType>[] | null | undefined,
): PermissionSetRecord[] {
  return (items || []).flatMap(({ meta }) => (meta ? [meta] : []));
}

function getMatchListItem(match: PermissionSetMatch): ListItem<string, PermissionSetMatch> {
  const { key, label, name, type, targetReadOnlyReason } = match;
  let secondaryLabel = type === 'Profile' ? undefined : name;
  if (targetReadOnlyReason) {
    secondaryLabel = `${name} • Managed, differences cannot be applied`;
  }
  return { id: key, label, secondaryLabel, value: key, meta: match };
}

interface UnmatchedSummary {
  count: number;
  openModal: () => void;
}

interface PermissionComparisonListsProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  unmatchedVisible: boolean;
  onContinueReady: (matches: PermissionSetMatch[] | null) => void;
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
  onContinueReady,
  onUnmatchedChange,
}) => {
  const sourceData = useProfilesAndPermSets(sourceOrg);
  const targetData = useProfilesAndPermSets(targetOrg);

  const [selectedProfileKeys, setSelectedProfileKeys] = useAtom(fromPermissionComparisonState.selectedProfileKeysState);
  const [selectedPermissionSetKeys, setSelectedPermissionSetKeys] = useAtom(fromPermissionComparisonState.selectedPermissionSetKeysState);
  const [sobjects, setSobjects] = useAtom(fromPermissionComparisonState.sobjectsState);
  const [selectedSObjects, setSelectedSObjects] = useAtom(fromPermissionComparisonState.selectedSObjectsState);

  const [includeManaged, setIncludeManaged] = useAtom(fromPermissionComparisonState.includeManagedPermissionSetsState);
  const [unmatchedModalOpen, setUnmatchedModalOpen] = useState(false);
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);

  const {
    permissionableSobjects,
    loading: permissionableSobjectsLoading,
    refresh: refreshPermissionableSobjects,
  } = usePermissionableSobjects(sourceOrg);
  const sobjectFilterFn = useMemo(() => getPermissionsSobjectFilter(permissionableSobjects), [permissionableSobjects]);

  const listsLoaded = !!sourceData.profiles && !!sourceData.permissionSets && !!targetData.profiles && !!targetData.permissionSets;
  const loading = !listsLoaded && !sourceData.hasError && !targetData.hasError;
  const hasError = sourceData.hasError || targetData.hasError;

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

  const { profileItems, permissionSetItems, managedCount } = useMemo(() => {
    const matched = matchResult?.matched || [];
    const permissionSetMatches = matched.filter(({ type }) => type === 'PermissionSet');
    return {
      profileItems: matchResult ? matched.filter(({ type }) => type === 'Profile').map(getMatchListItem) : null,
      permissionSetItems: matchResult
        ? permissionSetMatches.filter(({ targetReadOnlyReason }) => includeManaged || !targetReadOnlyReason).map(getMatchListItem)
        : null,
      managedCount: permissionSetMatches.filter(({ targetReadOnlyReason }) => !!targetReadOnlyReason).length,
    };
  }, [matchResult, includeManaged]);

  const selectedMatches = useMemo(() => {
    if (!matchResult) {
      return null;
    }
    const selectedKeys = new Set([...selectedProfileKeys, ...selectedPermissionSetKeys]);
    const matches = matchResult.matched.filter(({ key }) => selectedKeys.has(key));
    return matches.length ? matches : null;
  }, [matchResult, selectedProfileKeys, selectedPermissionSetKeys]);

  // The compare button lives in the page header, which the parent owns
  useEffect(() => {
    onContinueReady(selectedMatches);
  }, [onContinueReady, selectedMatches]);

  useEffect(() => {
    return () => onContinueReady(null);
  }, [onContinueReady]);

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

  const unmatchedCount = (matchResult?.sourceOnly.length || 0) + (matchResult?.targetOnly.length || 0);
  const hiddenProfileCount = sourceData.hiddenProfileCount + targetData.hiddenProfileCount;
  const failedOrgLabels = [sourceData.hasError ? sourceOrg.label : null, targetData.hasError ? targetOrg.label : null].filter(Boolean);
  const topBannerKey = `${targetOrg.uniqueId}-${unmatchedVisible}-${!!targetOrg.connectionError}-${failedOrgLabels.length > 0}`;

  useEffect(() => {
    onUnmatchedChange(unmatchedCount > 0 ? { count: unmatchedCount, openModal: () => setUnmatchedModalOpen(true) } : null);
  }, [onUnmatchedChange, unmatchedCount]);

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
          sourceOnly={matchResult.sourceOnly}
          targetOnly={matchResult.targetOnly}
          onClose={() => setUnmatchedModalOpen(false)}
        />
      )}
      {!!targetOrg.connectionError && (
        <div className="slds-p-horizontal_small slds-p-bottom_x-small">
          <ScopedNotification theme="error">
            The target org connection ({targetOrg.label}) has expired. Reconnect it to compare permissions.
          </ScopedNotification>
        </div>
      )}
      {!targetOrg.connectionError && failedOrgLabels.length > 0 && (
        <div className="slds-p-horizontal_small slds-p-bottom_x-small">
          <ScopedNotification theme="error">
            Unable to load profiles and permission sets from {failedOrgLabels.join(' and ')}.
            <button type="button" className="slds-button slds-m-left_x-small" onClick={handleRefresh}>
              Try Again
            </button>
          </ScopedNotification>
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
          sizes={[33, 33, 33]}
          minSize={[300, 300, 300]}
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
              hasError={hasError}
              autoFillContainerProps={innerListAutoFillProps}
              itemTrailingRenderer={renderDetailsPopover}
              headerContent={<HiddenProfilesNotice className="slds-m-vertical_xx-small" hiddenProfileCount={hiddenProfileCount} />}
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
              onSelected={setSelectedPermissionSetKeys}
              errorReattempt={handleRefresh}
              onRefresh={handleRefresh}
            />
          </div>
          <div className="slds-p-horizontal_x-small">
            <ConnectedSobjectListMultiSelect
              selectedOrg={sourceOrg}
              sobjects={sobjects}
              selectedSObjects={selectedSObjects}
              recentItemsEnabled
              recentItemsKey="sobject"
              filterFn={sobjectFilterFn}
              filterReady={!permissionableSobjectsLoading}
              autoFillContainerProps={innerListAutoFillProps}
              onSobjects={(nextSobjects: DescribeGlobalSObjectResult[] | null) => setSobjects(nextSobjects)}
              onSelectedSObjects={setSelectedSObjects}
              onRefresh={handleSobjectRefresh}
            />
          </div>
        </Split>
      </AutoFullHeightContainer>
    </>
  );
};

export const PermissionComparisonSelection: FunctionComponent = () => {
  const navigate = useNavigate();
  const sourceOrg = useAtomValue(selectedOrgState);
  const otherOrgs = useAtomValue(salesforceOrgsOmitSelectedState);
  const [targetOrgId, setTargetOrgId] = useAtom(fromPermissionComparisonState.targetOrgIdState);
  const setSelectedProfileKeys = useSetAtom(fromPermissionComparisonState.selectedProfileKeysState);
  const setSelectedPermissionSetKeys = useSetAtom(fromPermissionComparisonState.selectedPermissionSetKeysState);
  const resetIncludeManaged = useResetAtom(fromPermissionComparisonState.includeManagedPermissionSetsState);
  const setComparisonRequest = useSetAtom(fromPermissionComparisonState.comparisonRequestState);
  const selectedSObjects = useAtomValue(fromPermissionComparisonState.selectedSObjectsState);
  const [selectedMatches, setSelectedMatches] = useState<PermissionSetMatch[] | null>(null);
  const [unmatchedSummary, setUnmatchedSummary] = useState<UnmatchedSummary | null>(null);

  const targetOrg = useMemo(() => otherOrgs.find(({ uniqueId }) => uniqueId === targetOrgId) || null, [otherOrgs, targetOrgId]);
  const targetOrgType = getOrgType(targetOrg);
  const canContinue = !!targetOrg && !!selectedMatches;

  function handleTargetOrgChange(org: SalesforceOrgUi) {
    if (org.uniqueId === targetOrgId) {
      return;
    }
    // Matches are specific to a pair of orgs
    setSelectedProfileKeys([]);
    setSelectedPermissionSetKeys([]);
    resetIncludeManaged();
    setSelectedMatches(null);
    setTargetOrgId(org.uniqueId);
  }

  function handleContinue() {
    if (!canContinue || !selectedMatches || !targetOrg) {
      return;
    }
    setComparisonRequest({
      sourceOrgId: sourceOrg.uniqueId,
      targetOrgId: targetOrg.uniqueId,
      matches: selectedMatches,
      sobjects: selectedSObjects,
    });
    navigate('results');
  }

  usePrimaryActionShortcut(handleContinue, { disabled: !canContinue });

  return (
    <Page testId="permission-comparison-page">
      <RequireMetadataApiBanner />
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
            {otherOrgs.length === 0 && <span>Connect a second Salesforce org to compare permissions with {sourceOrg.label}</span>}
            {otherOrgs.length > 0 && !targetOrg && <span>Choose the org to compare {sourceOrg.label} with</span>}
            {targetOrg && !selectedMatches && <span>Select one or more profiles or permission sets to compare</span>}
            {targetOrg && selectedMatches && selectedSObjects.length === 0 && (
              <span className="slds-text-color_weak">
                Objects are optional. With none selected, every object, field and tab permission is compared.
              </span>
            )}
            {targetOrg && selectedMatches && selectedSObjects.length > 0 && (
              <span className="slds-text-color_weak">
                Object, field and tab permissions are limited to {formatNumber(selectedSObjects.length)}{' '}
                {pluralizeFromNumber('object', selectedSObjects.length)}.
              </span>
            )}
          </div>
        </PageHeaderRow>
      </PageHeader>
      {otherOrgs.length === 0 ? (
        <EmptyState
          headline="Connect another org to compare"
          subHeading="Compare Permissions requires at least two connected Salesforce orgs. Add another org from the org dropdown at the top of the page."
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
                Source Org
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
                <Icon
                  type="utility"
                  icon="forward"
                  className="slds-icon slds-icon-text-default slds-icon_x-small"
                  omitContainer
                  description="compared with"
                />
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
                <span>{formatNumber(unmatchedSummary.count)} only in one org (cannot be compared)</span>
                <button type="button" className="slds-button slds-m-left_x-small" onClick={unmatchedSummary.openModal}>
                  View
                </button>
              </div>
            )}
          </div>
          {!targetOrg && (
            <EmptyState
              headline="Select a target org"
              subHeading="Profiles and permission sets are matched by name between the two orgs. Differences can be applied to the target org."
              illustration={<ResearchIllustration />}
            />
          )}
          {targetOrg && (
            <PermissionComparisonLists
              key={targetOrg.uniqueId}
              sourceOrg={sourceOrg}
              targetOrg={targetOrg}
              unmatchedVisible={!!unmatchedSummary}
              onContinueReady={setSelectedMatches}
              onUnmatchedChange={setUnmatchedSummary}
            />
          )}
        </>
      )}
    </Page>
  );
};

export default PermissionComparisonSelection;
