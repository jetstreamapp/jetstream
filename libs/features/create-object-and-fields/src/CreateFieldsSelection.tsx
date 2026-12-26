import { css } from '@emotion/react';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import {
  getPermissionSetPortableItem,
  getProfilePortableItem,
  useNonInitialEffect,
  usePrimaryActionShortcut,
  useProfilesAndPermSets,
} from '@jetstream/shared/ui-utils';
import { SplitWrapper as Split } from '@jetstream/splitjs';
import { DescribeGlobalSObjectResult, ListItem, PermissionSetNoProfileRecord, PermissionSetWithProfileRecord } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  ConnectedSobjectListMultiSelect,
  ConnectedSobjectListMultiSelectRef,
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
  getAriaKeyshortcuts,
  getHiddenProfileMissingHint,
  getModifierKey,
} from '@jetstream/ui';
import { RequireMetadataApiBanner, filterCreateFieldsSobjects } from '@jetstream/ui-core';
import { applicationCookieState, selectSkipFrontdoorAuth, selectedOrgState } from '@jetstream/ui/app-state';
import { recentHistoryItemsDb } from '@jetstream/ui/db';
import { useAtom, useAtomValue } from 'jotai';
import { FunctionComponent, useEffect, useRef } from 'react';
import { Link, useNavigate } from 'react-router';
import * as fromCreateFieldsState from './create-fields.state';
import CreateNewObject from './create-new-object/CreateNewObject';

const HEIGHT_BUFFER = 170;

export interface CreateFieldsSelectionProps {}

export const CreateFieldsSelection: FunctionComponent<CreateFieldsSelectionProps> = () => {
  const navigate = useNavigate();
  const sobjectListRef = useRef<ConnectedSobjectListMultiSelectRef>(null);
  const selectedOrg = useAtomValue(selectedOrgState);
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);

  const renderPopoverTrigger = (recordType: ProfileOrPermSetRecordType) => (item: ListItem) => (
    <ProfileOrPermSetPopover
      org={selectedOrg}
      serverUrl={serverUrl}
      skipFrontDoorAuth={skipFrontDoorAuth}
      recordId={item.id}
      buttonTitle={`View details for ${item.label}`}
      recordType={recordType}
      meta={item.meta as PermissionSetWithProfileRecord | PermissionSetNoProfileRecord | undefined}
    />
  );

  const [profiles, setProfiles] = useAtom(fromCreateFieldsState.profilesState);
  const [selectedProfiles, setSelectedProfiles] = useAtom(fromCreateFieldsState.selectedProfilesPermSetState);

  const [permissionSets, setPermissionSets] = useAtom(fromCreateFieldsState.permissionSetsState);
  const [selectedPermissionSets, setSelectedPermissionSets] = useAtom(fromCreateFieldsState.selectedPermissionSetsState);

  const [sobjects, setSobjects] = useAtom(fromCreateFieldsState.sObjectsState);
  const [selectedSObjects, setSelectedSObjects] = useAtom(fromCreateFieldsState.selectedSObjectsState);

  const profilesAndPermSetsData = useProfilesAndPermSets(selectedOrg, profiles, permissionSets);

  const hasSelectionsMade = useAtomValue(fromCreateFieldsState.hasSelectionsMade);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profilesAndPermSetsData.profiles, profilesAndPermSetsData.permissionSets]);

  function handleSobjectChange(sobjects: DescribeGlobalSObjectResult[] | null) {
    setSobjects(sobjects);
  }

  function handleContinue() {
    if (!sobjects?.length) {
      return;
    }
    recentHistoryItemsDb.addItemToRecentHistoryItems(
      selectedOrg.uniqueId,
      'sobject',
      sobjects.map(({ name }) => name),
    );
  }

  usePrimaryActionShortcut(
    () => {
      handleContinue();
      navigate('configurator');
    },
    { disabled: !hasSelectionsMade },
  );

  return (
    <Page testId="create-field-selection-page">
      <RequireMetadataApiBanner />
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle icon={{ type: 'standard', icon: 'form' }} label="Create Fields" docsPath={APP_ROUTES.CREATE_FIELDS.DOCS} />
          <PageHeaderActions colType="actions" buttonType="separate">
            <CreateNewObject
              initialSelectedProfiles={selectedProfiles}
              initialSelectedPermissionSets={selectedPermissionSets}
              selectedOrg={selectedOrg}
              onClose={(createdNewObject) => {
                createdNewObject && sobjectListRef.current?.refresh();
              }}
            />
            {hasSelectionsMade && (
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
                  to="configurator"
                  onClick={handleContinue}
                >
                  Continue
                  <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
                </Link>
              </Tooltip>
            )}
            {!hasSelectionsMade && (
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
            {!hasSelectionsMade && <span>Choose at least one object and optionally profiles and permission sets.</span>}
          </div>
        </PageHeaderRow>
      </PageHeader>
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
            <ConnectedSobjectListMultiSelect
              ref={sobjectListRef}
              label="Object(s) to create fields on"
              selectedOrg={selectedOrg}
              sobjects={sobjects}
              selectedSObjects={selectedSObjects}
              recentItemsEnabled
              recentItemsKey="sobject"
              filterFn={filterCreateFieldsSobjects}
              selectionSetSurface="create-fields"
              onSobjects={handleSobjectChange}
              onSelectedSObjects={setSelectedSObjects}
            />
          </div>
          <div className="slds-p-horizontal_x-small">
            <ListWithFilterMultiSelect
              labels={{
                listHeading: 'Add FLS to Profiles',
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
                surface: 'create-fields',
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
                listHeading: 'Add FLS to Permission Sets',
                filter: 'Filter Permission Sets',
                descriptorSingular: 'permission set',
                descriptorPlural: 'permission sets',
              }}
              items={permissionSets}
              allowRefresh
              lastRefreshed={profilesAndPermSetsData.lastRefreshed}
              selectedItems={selectedPermissionSets}
              loading={profilesAndPermSetsData.loading}
              isReloading={profilesAndPermSetsData.isReloading}
              hasError={profilesAndPermSetsData.hasError}
              itemTrailingRenderer={renderPopoverTrigger('PermissionSet')}
              selectionSets={{
                itemType: 'permissionSet',
                surface: 'create-fields',
                org: selectedOrg,
                getPortableItem: getPermissionSetPortableItem,
              }}
              onSelected={setSelectedPermissionSets}
              errorReattempt={profilesAndPermSetsData.fetchMetadata}
              onRefresh={() => profilesAndPermSetsData.fetchMetadata(true)}
            />
          </div>
        </Split>
      </AutoFullHeightContainer>
    </Page>
  );
};

export default CreateFieldsSelection;
