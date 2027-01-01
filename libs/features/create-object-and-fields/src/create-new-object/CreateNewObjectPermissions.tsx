import {
  getPermissionSetPortableItem,
  getProfilePortableItem,
  useNonInitialEffect,
  useProfilesAndPermSets,
} from '@jetstream/shared/ui-utils';
import { ListItem, PermissionSetNoProfileRecord, PermissionSetWithProfileRecord, SalesforceOrgUi } from '@jetstream/types';
import {
  EmptyState,
  Grid,
  GridCol,
  HiddenProfilesNotice,
  ListWithFilterMultiSelect,
  ProfileOrPermSetPopover,
  ProfileOrPermSetRecordType,
  Radio,
  RadioGroup,
  getHiddenProfileMissingHint,
} from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtom, useAtomValue } from 'jotai';
import { Fragment, useEffect } from 'react';
import * as fromCreateObjectState from './create-object-state';
import { CreateObjectPermissions, ObjectPermissionGranularState } from './create-object-types';
import { CreateNewObjectPermissionsCheckboxes } from './CreateNewObjectPermissionsCheckboxes';

function getDefaultPermissions(): CreateObjectPermissions {
  return {
    allowCreate: true,
    allowDelete: true,
    allowEdit: true,
    allowRead: true,
    modifyAllRecords: true,
    viewAllRecords: true,
    viewAllFields: true,
  };
}

export interface CreateNewObjectPermissionsProps {
  selectedOrg: SalesforceOrgUi;
  loading: boolean;
}

export const CreateNewObjectPermissions = ({ selectedOrg, loading }: CreateNewObjectPermissionsProps) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);

  const [profiles, setProfiles] = useAtom(fromCreateObjectState.profilesState);
  const [selectedProfiles, setSelectedProfiles] = useAtom(fromCreateObjectState.selectedProfilesState);

  const [permissionSets, setPermissionSets] = useAtom(fromCreateObjectState.permissionSetsState);
  const [selectedPermissionSets, setSelectedPermissionSets] = useAtom(fromCreateObjectState.selectedPermissionSetsState);

  const [objectPermissionsState, setObjectPermissionsState] = useAtom(fromCreateObjectState.objectPermissionsState);

  const selectedProfilesPermSets = useAtomValue(fromCreateObjectState.selectedProfileAndPermLesWithLabelSelector);

  const profilesAndPermSetsData = useProfilesAndPermSets(selectedOrg, profiles, permissionSets);

  const renderPopoverTrigger = (recordType: ProfileOrPermSetRecordType) => (item: ListItem) => (
    <ProfileOrPermSetPopover
      org={selectedOrg}
      serverUrl={serverUrl}
      skipFrontDoorAuth={skipFrontDoorAuth}
      recordId={item.id}
      recordType={recordType}
      meta={item.meta as PermissionSetWithProfileRecord | PermissionSetNoProfileRecord | undefined}
    />
  );

  // When profiles are selected or de-selected, keep the permissions in sync
  useEffect(() => {
    setObjectPermissionsState((prevValue) => {
      if (prevValue.scope === 'GRANULAR') {
        // If the scope is already 'ALL', we don't need to do anything
        const newValue: ObjectPermissionGranularState = { ...prevValue, permissions: {} };
        [...selectedProfiles, ...selectedPermissionSets].forEach((profileOrPermSet) => {
          if (!prevValue.permissions[profileOrPermSet]) {
            newValue.permissions[profileOrPermSet] = getDefaultPermissions();
          } else {
            newValue.permissions[profileOrPermSet] = { ...prevValue.permissions[profileOrPermSet] };
          }
        });
        return newValue;
      }
      return prevValue;
    });
  }, [selectedProfiles, selectedPermissionSets, setObjectPermissionsState]);

  useNonInitialEffect(() => {
    setProfiles(profilesAndPermSetsData.profiles);
    setPermissionSets(profilesAndPermSetsData.permissionSets);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profilesAndPermSetsData.profiles, profilesAndPermSetsData.permissionSets]);

  function handlePermissionScopeChange(value: 'ALL' | 'GRANULAR') {
    setObjectPermissionsState((prevValue) => {
      if (prevValue.scope === value) {
        return prevValue;
      }

      if (value === 'ALL') {
        return {
          scope: 'ALL',
          permissions: getDefaultPermissions(),
        };
      }

      return {
        scope: 'GRANULAR',
        permissions: selectedProfilesPermSets.reduce((acc: ObjectPermissionGranularState['permissions'], { value }) => {
          acc[value] = getDefaultPermissions();
          return acc;
        }, {}),
      };
    });
  }

  function handlePermissionsAllChange(value: CreateObjectPermissions) {
    setObjectPermissionsState({
      scope: 'ALL',
      permissions: value,
    });
  }

  function handlePermissionsGranularChange(value: CreateObjectPermissions, profileOrPermSet: string) {
    setObjectPermissionsState((prevValue) => {
      if (prevValue.scope === 'ALL') {
        return {
          scope: 'GRANULAR',
          permissions: {
            [profileOrPermSet]: value,
          },
        };
      }
      return {
        scope: 'GRANULAR',
        permissions: {
          ...prevValue.permissions,
          [profileOrPermSet]: value,
        },
      };
    });
  }

  return (
    <Grid gutters>
      <GridCol size={4}>
        <ListWithFilterMultiSelect
          autoFillContainerProps={{ bottomBuffer: 200 }}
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
          disabled={loading}
          itemTrailingRenderer={renderPopoverTrigger('Profile')}
          selectionSets={{
            itemType: 'profile',
            surface: 'create-object',
            org: selectedOrg,
            getPortableItem: getProfilePortableItem,
            getMissingItemHint: (missing) => getHiddenProfileMissingHint(missing, profilesAndPermSetsData.hiddenProfileCount),
          }}
          headerContent={
            <HiddenProfilesNotice className="slds-m-vertical_xx-small" hiddenProfileCount={profilesAndPermSetsData.hiddenProfileCount} />
          }
          onSelected={setSelectedProfiles}
          errorReattempt={profilesAndPermSetsData.fetchMetadata}
          onRefresh={() => profilesAndPermSetsData.fetchMetadata(true)}
        />
      </GridCol>
      <GridCol size={4}>
        <ListWithFilterMultiSelect
          autoFillContainerProps={{ bottomBuffer: 200 }}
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
          disabled={loading}
          itemTrailingRenderer={renderPopoverTrigger('PermissionSet')}
          selectionSets={{
            itemType: 'permissionSet',
            surface: 'create-object',
            org: selectedOrg,
            getPortableItem: getPermissionSetPortableItem,
          }}
          onSelected={setSelectedPermissionSets}
          errorReattempt={profilesAndPermSetsData.fetchMetadata}
          onRefresh={() => profilesAndPermSetsData.fetchMetadata(true)}
        />
      </GridCol>
      <GridCol size={4} className="slds-p-left_large">
        <h2 className="slds-text-heading_medium slds-grow slds-m-bottom_xx-small">Object Permissions</h2>

        <RadioGroup label="Permission Scope" className="slds-m-bottom_x-small">
          <Radio
            id="all-permissions"
            name="permissions-group"
            label="Apply Same Permissions to All"
            value="ALL"
            checked={objectPermissionsState.scope === 'ALL'}
            onChange={(value) => handlePermissionScopeChange(value as 'ALL' | 'GRANULAR')}
            disabled={loading}
          />
          <Radio
            id="granular-permissions"
            name="permissions-group"
            label="Apply Granular Permissions"
            value="GRANULAR"
            checked={objectPermissionsState.scope === 'GRANULAR'}
            onChange={(value) => handlePermissionScopeChange(value as 'ALL' | 'GRANULAR')}
            disabled={loading}
          />
        </RadioGroup>

        <hr className="slds-m-vertical_xx-small" />

        {objectPermissionsState.scope === 'ALL' && (
          <CreateNewObjectPermissionsCheckboxes
            id="all"
            label="All Profiles and Permission Sets"
            loading={loading}
            objectPermissions={objectPermissionsState.permissions}
            onChange={(value) => handlePermissionsAllChange(value)}
          />
        )}

        {objectPermissionsState.scope === 'GRANULAR' && (
          <>
            {selectedProfilesPermSets.length === 0 && <EmptyState headline="Choose at least one Profile or Permission Set" size="small" />}
            {selectedProfilesPermSets
              .filter(({ value }) => objectPermissionsState.permissions[value])
              .map((item) => (
                <Fragment key={item.value}>
                  <CreateNewObjectPermissionsCheckboxes
                    id={item.value}
                    label={item.label}
                    loading={loading}
                    objectPermissions={objectPermissionsState.permissions[item.value]}
                    onChange={(value) => handlePermissionsGranularChange(value, item.value)}
                  />
                </Fragment>
              ))}
          </>
        )}
      </GridCol>
    </Grid>
  );
};

export default CreateNewObjectPermissions;
