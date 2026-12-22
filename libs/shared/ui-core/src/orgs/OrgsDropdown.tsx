import { css } from '@emotion/react';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { AddOrgHandlerFn, Maybe, OrgGroup, SalesforceOrgUi } from '@jetstream/types';
import { Badge, ComboboxWithGroupedItemsRef, Grid, HEADER_BREAKPOINTS, Icon, Tooltip, visuallyHiddenBelow } from '@jetstream/ui';
import {
  fromAppState,
  getRecentlySelectedOrgForGroup,
  setRecentlySelectedOrgsToStorage,
  useCanPerformOperation,
} from '@jetstream/ui/app-state';
import classNames from 'classnames';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { Fragment, FunctionComponent, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import { OrgsCombobox, useOrgPermissions } from '..';
import { AddOrg } from './AddOrg';
import { OrgActivitySync } from './OrgActivitySync';
import { ORG_GROUP_INLINE_TRIGGER_CLASS, OrganizationGroupSelector } from './OrganizationGroupSelector';
import { OrgInfoPopover } from './OrgInfoPopover';
import { OrgPersistence } from './OrgPersistence';
import { getOrgExpirationBadge, getOrgExpirationTooltip, useOrgExpiration } from './useOrgExpiration';
import { useUpdateOrgs } from './useUpdateOrgs';

const condensedMediaQuery = `@media (max-width: ${HEADER_BREAKPOINTS.condensed}px)`;

/** Visually hidden on narrow viewports, but still the element's accessible name */
const condensedHiddenTextCss = visuallyHiddenBelow(HEADER_BREAKPOINTS.condensed);

/** The icon's trailing margin only separates it from the text, which is hidden on narrow viewports */
const badgeIconCss = css`
  ${condensedMediaQuery} {
    margin-right: 0;
  }
`;

const condensedIconOnlyButtonCss = css`
  ${condensedMediaQuery} {
    .slds-button__icon_left {
      margin-right: 0;
    }
  }
`;

/**
 * Takes a comfortable width when there is room and gives way before the header actions are pushed off screen. The
 * explicit width matters: the header sizes the org cluster to its content, and an input's intrinsic width is much
 * narrower than this, so a flex-basis alone never grew past it.
 */
const elasticComboboxCss = css`
  flex: 0 1 21.25rem;
  width: 21.25rem;
  min-width: 6rem;
  /* Narrower on mid-size screens so the header actions are not the first thing to give way */
  @media (max-width: ${HEADER_BREAKPOINTS.compact}px) {
    flex-basis: 16rem;
    width: 16rem;
  }
`;

/** Joins the group trigger and the org switcher into one control, like an input add-on */
const attachedGroupSelectorCss = css`
  .${ORG_GROUP_INLINE_TRIGGER_CLASS} {
    border-top-right-radius: 0;
    border-bottom-right-radius: 0;
    /* The label gives the button its line height; once it is visually hidden the button would collapse to the icon's height */
    min-height: calc(1.875rem + 2px);
    vertical-align: top;
    margin-right: -1px;
    position: relative;
    &:focus {
      z-index: 1;
    }
  }
  .slds-combobox__input {
    border-top-left-radius: 0;
    border-bottom-left-radius: 0;
  }
`;

const ORG_TYPE_SHORT_LABEL: Partial<Record<string, string>> = {
  Production: 'Prod',
  Developer: 'Dev',
};

/** Full org type label, swapped for a short form on narrow viewports (the badge title keeps the full name) */
function OrgTypeLabel({ orgType }: { orgType: string }) {
  const shortLabel = ORG_TYPE_SHORT_LABEL[orgType];
  if (!shortLabel) {
    return <>{orgType}</>;
  }
  return (
    <>
      <span css={condensedHiddenTextCss}>{orgType}</span>
      <span
        aria-hidden="true"
        css={css`
          display: none;
          ${condensedMediaQuery} {
            display: inline;
          }
        `}
      >
        {shortLabel}
      </span>
    </>
  );
}

interface OrgsDropdownProps {
  addOrgsButtonClassName?: string;
  omitAddOrgsButton?: boolean;
  omitOrganizationSelector?: boolean;
  /**
   * Override for handling the add org action.
   * This is used in the desktop app to open the browser for the login process.
   */
  onAddOrgHandlerFn?: AddOrgHandlerFn;
}

export const OrgsDropdown: FunctionComponent<OrgsDropdownProps> = ({
  addOrgsButtonClassName,
  omitOrganizationSelector,
  omitAddOrgsButton,
  onAddOrgHandlerFn,
}) => {
  const allOrgs = useAtomValue(fromAppState.salesforceOrgsState);
  const orgs = useAtomValue(fromAppState.salesforceOrgsForGroupSelector);
  const selectedOrg = useAtomValue(fromAppState.selectedOrgStateWithoutPlaceholder);
  const { hasMetadataAccess } = useOrgPermissions(selectedOrg);
  const [selectedOrgId, setSelectedOrgId] = useAtom(fromAppState.selectedOrgIdState);
  const orgType = useAtomValue(fromAppState.selectedOrgType);
  const orgGroups = useAtomValue(fromAppState.orgGroupsState);
  const hasOrgGroupsConfigured = useAtomValue(fromAppState.orgGroupExistsSelector);
  const setActiveOrgGroup = useSetAtom(fromAppState.ActiveOrgGroupState);
  const activeOrgGroup = useAtomValue(fromAppState.jetstreamActiveGroupSelector);
  const canConnectOrgs = useCanPerformOperation('orgs.connect');
  const navigate = useNavigate();

  const { actionInProgress, orgLoading, handleAddOrg, handleRemoveOrg, handleUpdateOrg } = useUpdateOrgs();
  const orgExpiration = useOrgExpiration(selectedOrg);
  const expirationBadge = getOrgExpirationBadge(orgExpiration);

  const orgsComboboxRef = useRef<ComboboxWithGroupedItemsRef>(null);
  // Removing the selected org unmounts the info popover together with its trigger, so the popover's
  // own return-focus has nowhere to go. Remember which org is being removed and hand focus to the org
  // switcher once the selection has moved off it.
  const removedOrgIdPendingFocusRef = useRef<string | null>(null);

  useEffect(() => {
    const removedOrgId = removedOrgIdPendingFocusRef.current;
    if (removedOrgId && selectedOrg?.uniqueId !== removedOrgId) {
      removedOrgIdPendingFocusRef.current = null;
      orgsComboboxRef.current?.focusInput();
    }
  }, [selectedOrg]);

  async function handleRemoveOrgAndFocusSwitcher(org: SalesforceOrgUi) {
    removedOrgIdPendingFocusRef.current = org.uniqueId;
    const removed = await handleRemoveOrg(org);
    if (!removed) {
      removedOrgIdPendingFocusRef.current = null;
    }
  }

  // Save selected org to recently selected orgs in storage whenever it changes, so that it can be pre-selected when switching between groups
  useEffect(() => {
    if (!selectedOrgId) {
      return;
    }
    const groupId = orgGroups.find((group) => group.orgs.some((org) => org.uniqueId === selectedOrgId))?.id || null;
    setRecentlySelectedOrgsToStorage({ groupId, orgId: selectedOrgId });
  }, [orgGroups, selectedOrgId]);

  function handleManageOrgs() {
    navigate({ pathname: APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE, search: APP_ROUTES.SALESFORCE_ORG_GROUPS.SEARCH_PARAM });
  }

  function handleOrgGroupChange(group: Maybe<OrgGroup>) {
    if (group && (!selectedOrg || !group.orgs.find(({ uniqueId }) => uniqueId === selectedOrg.uniqueId))) {
      // Try to select the recently selected org for this group
      const recentOrgId = getRecentlySelectedOrgForGroup(group.id);
      const recentOrgExists = recentOrgId && group.orgs.find(({ uniqueId }) => uniqueId === recentOrgId);

      if (recentOrgExists) {
        setSelectedOrgId(recentOrgId);
      } else {
        const firstOrgUniqueId = group.orgs?.[0]?.uniqueId || null;
        setSelectedOrgId(firstOrgUniqueId);
      }
    } else if (!group && (!selectedOrg || selectedOrg.jetstreamOrganizationId != null)) {
      const orgsWithNoGroup = allOrgs.filter(({ jetstreamOrganizationId }) => !jetstreamOrganizationId);

      // Try to select the recently selected org for no group
      const recentOrgId = getRecentlySelectedOrgForGroup(null);
      const recentOrgExists = recentOrgId && orgsWithNoGroup.find(({ uniqueId }) => uniqueId === recentOrgId);

      if (recentOrgExists) {
        setSelectedOrgId(recentOrgId);
      } else {
        const firstUnassignedOrgId = orgsWithNoGroup?.[0]?.uniqueId || null;
        setSelectedOrgId(firstUnassignedOrgId);
      }
    }
    setActiveOrgGroup(group?.id);
  }

  const groupSelector =
    !omitOrganizationSelector && hasOrgGroupsConfigured ? (
      <OrganizationGroupSelector
        variant="inline"
        groups={orgGroups}
        selectedGroup={activeOrgGroup}
        salesforceOrgsWithoutGroup={allOrgs.filter((org) => !org.jetstreamOrganizationId).length}
        onSelection={handleOrgGroupChange}
      />
    ) : null;

  return (
    <Fragment>
      <OrgPersistence />
      <OrgActivitySync />
      <Grid noWrap verticalAlign="center">
        {!hasMetadataAccess && (
          <Tooltip
            id={`limited-org-access`}
            // The explanation is only in the tooltip, so keyboard users need to be able to reach it
            triggerTabIndex={0}
            content={`Your user does not have the permission "Modify Metadata Through Metadata API Functions" Or "Modify All Data". Some Jetstream features will not work properly.`}
          >
            <div className={classNames('slds-col slds-p-around_xx-small')}>
              <Badge type="warning" title="Limited Access">
                <Icon type="utility" icon="warning" className="slds-icon_xx-small slds-m-right_xx-small" svgCss={badgeIconCss} />
                <span css={condensedHiddenTextCss}>Limited Access</span>
              </Badge>
            </div>
          </Tooltip>
        )}
        {expirationBadge && (
          <Tooltip
            id="org-connection-status"
            // The badge text is hidden on narrow windows, leaving the tooltip as the only explanation
            triggerTabIndex={0}
            content={getOrgExpirationTooltip(orgExpiration, selectedOrg?.connectionError)}
          >
            <div className={classNames('slds-col slds-p-around_xx-small')}>
              <Badge type={expirationBadge.badgeType} title={expirationBadge.label}>
                <Icon
                  type="utility"
                  icon={expirationBadge.icon}
                  className="slds-icon_xx-small slds-m-right_xx-small"
                  containerClassname="slds-icon_container slds-current-color"
                  svgCss={badgeIconCss}
                />
                <span css={condensedHiddenTextCss}>{expirationBadge.label}</span>
              </Badge>
            </div>
          </Tooltip>
        )}
        {orgType && (
          <div className={classNames('slds-col slds-p-around_xx-small')}>
            {/* Never hidden - knowing you are pointed at production is a safety cue - but abbreviated when space is tight */}
            <Badge type={orgType === 'Production' ? 'warning' : 'light'} title={orgType}>
              <OrgTypeLabel orgType={orgType} />
            </Badge>
          </div>
        )}
        <div
          className="slds-col slds-grid slds-grid_vertical-align-center"
          css={[
            css`
              flex: 1 1 auto;
              flex-wrap: nowrap;
              min-width: 0;
            `,
            groupSelector && attachedGroupSelectorCss,
          ]}
        >
          {groupSelector}
          <OrgsCombobox
            ref={orgsComboboxRef}
            orgs={orgs}
            selectedOrg={selectedOrg}
            disabled={actionInProgress}
            minWidth={0}
            containerCss={elasticComboboxCss}
            onSelected={(org: SalesforceOrgUi) => setSelectedOrgId(org.uniqueId)}
            onManageOrgs={handleManageOrgs}
          />
        </div>
        {selectedOrg && (
          <div className="slds-col slds-m-horizontal--xx-small org-info-button">
            <OrgInfoPopover
              org={selectedOrg}
              loading={orgLoading}
              disableOrgActions={actionInProgress}
              onAddOrg={handleAddOrg}
              onAddOrgHandlerFn={onAddOrgHandlerFn}
              onRemoveOrg={handleRemoveOrgAndFocusSwitcher}
              onUpdateOrg={handleUpdateOrg}
            />
          </div>
        )}
        {!omitAddOrgsButton && canConnectOrgs && (
          <div className="slds-col" css={condensedIconOnlyButtonCss} title="Add Org">
            <AddOrg
              className={addOrgsButtonClassName}
              labelCss={condensedHiddenTextCss}
              onAddOrg={handleAddOrg}
              onAddOrgHandlerFn={onAddOrgHandlerFn}
              showManageOrgsLink
              disabled={actionInProgress}
            />
          </div>
        )}
      </Grid>
    </Fragment>
  );
};

export default OrgsDropdown;
