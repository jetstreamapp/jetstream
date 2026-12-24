import { KeyboardSensor, PointerSensor, Sensors } from '@dnd-kit/dom';
import { useDraggable } from '@dnd-kit/react';
import { css } from '@emotion/react';
import { getOrgType } from '@jetstream/shared/ui-utils';
import { AddOrgHandlerFn, getSalesforceOauthClient, SalesforceOrgUi } from '@jetstream/types';
import { Badge, Grid, Icon } from '@jetstream/ui';
import { OrgInfoPopover, useUpdateOrgs } from '@jetstream/ui-core';
import { MiddleTruncatedText } from './MiddleTruncatedText';
import { DraggableSfdcCard } from './organization-group.types';
import { getOrgCardHeadingId, SalesforceOrgCardConnectionRefresh } from './SalesforceOrgCardConnectionRefresh';

/**
 * Once a draggable has a handle, dnd-kit starts pointer drags from the handle alone. The handle exists
 * so the keyboard and the button role have somewhere to live that is not the card (which holds other
 * controls) — a mouse can still pick the card up anywhere, as it always could. Clicks on the card's
 * own buttons are left alone by the sensor's default `preventActivation`.
 */
const ORG_CARD_DRAG_SENSORS: Sensors = [
  PointerSensor.configure({ activatorElements: ({ element, handle }) => [element, handle] }),
  KeyboardSensor,
];

interface SalesforceOrgCardDraggableProps {
  org: SalesforceOrgUi;
  isActive: boolean;
  /**
   * If provided, this will be used instead of the default addOrg function.
   * This is used in the desktop app to open the browser for the login process.
   */
  onAddOrgHandlerFn?: AddOrgHandlerFn;
}

export function SalesforceOrgCardDraggable({ org, isActive, onAddOrgHandlerFn }: SalesforceOrgCardDraggableProps) {
  const { actionInProgress, orgLoading, handleAddOrg, handleRemoveOrg, handleUpdateOrg } = useUpdateOrgs();
  const orgType = getOrgType(org);

  // A dedicated drag handle keeps dnd-kit's role="button"/tabindex off the card itself — the card
  // contains interactive children (org popover, refresh), which a button role must not
  const { ref, handleRef, isDragging } = useDraggable<DraggableSfdcCard>({
    id: org.uniqueId,
    type: 'SalesforceOrg',
    data: { uniqueId: org.uniqueId, organizationId: org.jetstreamOrganizationId ?? null, label: org.label },
    sensors: ORG_CARD_DRAG_SENSORS,
  });

  return (
    <div
      ref={ref}
      data-testid={`salesforce-org-${org.label}`}
      style={{ opacity: isDragging ? 0.75 : 1 }}
      css={css`
        width: 24rem;
        position: relative;
        border-radius: var(--slds-c-card-radius-border, var(--slds-g-radius-border-2, 0.5rem));
      `}
    >
      <div
        css={css`
          height: 120px;
          /* The card can be dragged from anywhere — the slds-box_link hover rule would otherwise show a
             pointer cursor, implying it is clickable */
          &&:hover {
            cursor: grab;
          }
          &&:active {
            cursor: grabbing;
          }
          border-radius: var(--slds-c-card-radius-border, var(--slds-g-radius-border-2, 0.5rem));
          border: 0.5px solid
            ${org.connectionError ? 'var(--slds-g-color-error-base-40, #ea001e)' : 'var(--slds-g-color-border-1, #c9c9c9)'};
          box-shadow: var(--slds-g-shadow-1, 0px 2px 2px rgba(0, 0, 0, 0.1));
          ${
            isActive
              ? `::after {
            content: '';
            position: absolute;
            top: 0;
            right: 0;
            border-radius: 0 var(--slds-c-card-radius-border, var(--slds-g-radius-border-2, 0.5rem)) 0 0;
            border-left: 1rem solid transparent;
            border-bottom: 1rem solid transparent;
            border-right: 1rem solid transparent;
            border-right-color: var(--slds-g-color-brand-base-60, #1b96ff);
            border-top: 1rem solid transparent;
            border-top-color: var(--slds-g-color-brand-base-60, #1b96ff);
          }`
              : ''
          }
        `}
        className="slds-box slds-box_link slds-box_x-small slds-media slds-is-relative"
      >
        <div className="slds-media__body slds-p-around_xx-small">
          <Grid align="spread" className="slds-m-right_medium">
            <Grid
              verticalAlign="center"
              css={css`
                min-width: 0;
                flex: 1 1 auto;
              `}
            >
              <button
                ref={handleRef}
                type="button"
                aria-label={`Move ${org.label}`}
                className="slds-button slds-button_icon slds-button_icon-x-small slds-m-right_xx-small"
                css={css`
                  cursor: grab;
                  &:active {
                    cursor: grabbing;
                  }
                `}
              >
                <Icon type="utility" icon="drag_and_drop" className="slds-button__icon" omitContainer />
              </button>
              {/* Focus target when the card's connection controls disappear after a refresh */}
              <h2
                id={getOrgCardHeadingId(org.uniqueId)}
                tabIndex={-1}
                className="slds-text-heading_small"
                css={css`
                  min-width: 0;
                  flex: 1 1 auto;
                `}
              >
                {/* The end of a username is what distinguishes sandboxes, so truncate the middle of default labels */}
                {org.label === org.username ? (
                  <MiddleTruncatedText text={org.label} />
                ) : (
                  <span className="slds-truncate" title={org.label}>
                    {org.label}
                  </span>
                )}
              </h2>
            </Grid>
            <Grid verticalAlign="center" className="slds-shrink-none slds-m-left_x-small">
              {org.color && (
                <div
                  className="slds-swatch slds-m-right_x-small"
                  css={css`
                    background: ${org.color};
                  `}
                />
              )}
              <OrgInfoPopover
                org={org}
                loading={orgLoading}
                disableOrgActions={actionInProgress}
                iconButtonClassName="slds-button slds-button_icon slds-button_icon-border-filled slds-button_icon-x-small"
                onAddOrg={handleAddOrg}
                onAddOrgHandlerFn={onAddOrgHandlerFn}
                onRemoveOrg={handleRemoveOrg}
                onUpdateOrg={handleUpdateOrg}
              />
            </Grid>
          </Grid>

          <SalesforceOrgCardConnectionRefresh
            onAddOrg={handleAddOrg}
            org={org}
            onAddOrgHandlerFn={onAddOrgHandlerFn}
            onRemoveOrg={handleRemoveOrg}
          />

          <Grid verticalAlign="center" className="slds-m-top_x-small">
            <span className="slds-m-right_x-small">{org.organizationId}</span>
            {orgType && (
              <Badge type={orgType === 'Production' ? 'warning' : 'light'} title={orgType}>
                {orgType}
              </Badge>
            )}
            {/* Only the external client app is marked, so the orgs still on the connected app are the unmarked ones */}
            {getSalesforceOauthClient(org.oauthClient) === 'ECA' && (
              <Badge className="slds-m-left_xx-small" type="light" title="Connected with the external client app">
                ECA
                <span className="slds-assistive-text"> (connected with the external client app)</span>
              </Badge>
            )}
          </Grid>
          <MiddleTruncatedText text={org.instanceUrl} tailLength={24} />
        </div>
      </div>
      {isActive && (
        <Icon
          type="utility"
          icon="check"
          className="slds-icon slds-icon-text-check slds-icon_x-small"
          containerClassname="slds-icon_container slds-visual-picker__text-check"
        />
      )}
    </div>
  );
}
