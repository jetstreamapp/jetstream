import { css } from '@emotion/react';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import { Maybe, OrgGroup } from '@jetstream/types';
import { Badge, Grid, HEADER_BREAKPOINTS, Icon, List, Popover, PopoverProps, PopoverRef, visuallyHiddenBelow } from '@jetstream/ui';
import { ReactNode, useRef } from 'react';
import { Link } from 'react-router';

/**
 * The selector stacks above the org switcher inside the 3.125rem global header. A normal line box
 * (1.5 × the header font) made the stack overflow the header, and the navbar painted over the bottom
 * of the switcher's focus ring; a single line height keeps the whole stack, ring included, inside.
 */
const compactLineHeightCss = css`
  line-height: 1.2;
`;

const NO_GROUP_KEY = 'no-group';

/** Class on the inline trigger, so a parent can visually attach it to the control beside it */
export const ORG_GROUP_INLINE_TRIGGER_CLASS = 'org-group-inline-trigger';

/** On narrow viewports the inline trigger shows only its icon; the group name stays its accessible name */
const inlineLabelCss = [
  css`
    display: inline-block;
    max-width: 8rem;
    vertical-align: bottom;
  `,
  visuallyHiddenBelow(HEADER_BREAKPOINTS.condensed),
];

const inlineIconCss = css`
  @media (max-width: ${HEADER_BREAKPOINTS.condensed}px) {
    margin-right: 0;
  }
`;

interface OrganizationGroupSelectorProps {
  groups: OrgGroup[];
  selectedGroup?: Maybe<OrgGroup>;
  salesforceOrgsWithoutGroup: number;
  size?: 'small' | 'medium';
  /**
   * `stacked` shows the active group's name above a small link-style trigger.
   * `inline` is a single button showing the active group's name, sized to sit on the same row as the org switcher.
   */
  variant?: 'stacked' | 'inline';
  onSelection: (group?: Maybe<OrgGroup>) => void;
}

interface OrganizationPopoverProps {
  selectedGroup?: Maybe<OrgGroup>;
  groups: OrgGroup[];
  salesforceOrgsWithoutGroup: number;
  buttonProps: PopoverProps['buttonProps'];
  buttonStyle?: PopoverProps['buttonStyle'];
  /** Class on the popover's wrapper, which is the element a parent flex row sizes */
  wrapperClassName?: string;
  children: ReactNode;
  onSelection: (group?: Maybe<OrgGroup>) => void;
}

/** A row in the group list: a group, or the "no group" choice that clears the selection */
interface GroupChoice {
  key: string;
  name: string;
  orgCount: number;
  group: Maybe<OrgGroup>;
}

export function OrganizationGroupSelector({
  groups,
  selectedGroup,
  salesforceOrgsWithoutGroup,
  size,
  variant = 'stacked',
  onSelection,
}: OrganizationGroupSelectorProps) {
  if (variant === 'inline') {
    const label = selectedGroup?.name ?? 'Choose Group';
    return (
      <OrganizationGroupPopover
        selectedGroup={selectedGroup}
        groups={groups}
        salesforceOrgsWithoutGroup={salesforceOrgsWithoutGroup}
        onSelection={onSelection}
        // The org switcher beside it is the elastic part of the row; this button already truncates its own label
        wrapperClassName="slds-shrink-none"
        buttonProps={{
          className: `slds-button slds-button_neutral ${ORG_GROUP_INLINE_TRIGGER_CLASS}`,
          title: selectedGroup ? `Org group: ${selectedGroup.name} (switch group)` : 'Choose Group',
          // The visible group name leads the accessible name (2.5.3) and says what the button does
          'aria-label': selectedGroup ? `${selectedGroup.name}, switch group` : undefined,
          'data-testid': 'org-group-selector',
        }}
      >
        <Icon type="utility" icon="groups" className="slds-button__icon slds-button__icon_left" svgCss={inlineIconCss} omitContainer />
        <span className="slds-truncate" css={inlineLabelCss}>
          {label}
        </span>
      </OrganizationGroupPopover>
    );
  }

  // One tree for both states: the popover (and so its trigger) must survive a selection, because the
  // popover hands focus back to the trigger when it closes. Rendering a separate tree per state
  // remounted the trigger on every change and dropped keyboard focus to <body>.
  return (
    <Grid className="slds-align_absolute-center" verticalAlign="center" css={compactLineHeightCss}>
      {selectedGroup && (
        <p
          css={css`
            font-size: ${size === 'small' ? '10px;' : '14px'}
            margin-bottom: -2px;
          `}
        >
          {selectedGroup.name}
        </p>
      )}
      <OrganizationGroupPopover
        selectedGroup={selectedGroup}
        groups={groups}
        salesforceOrgsWithoutGroup={salesforceOrgsWithoutGroup}
        onSelection={onSelection}
        buttonProps={{
          className: 'slds-button slds-m-left_xx-small',
          // "Switch" alone is ambiguous out of context; the visible text stays part of the name (2.5.3)
          'aria-label': selectedGroup ? 'Switch group' : undefined,
        }}
        buttonStyle={{
          fontSize: '10px',
          lineHeight: 'unset',
        }}
      >
        {selectedGroup ? 'Switch' : 'Choose Group'}
      </OrganizationGroupPopover>
    </Grid>
  );
}

const OrganizationGroupPopover = ({
  selectedGroup,
  groups,
  salesforceOrgsWithoutGroup,
  buttonProps,
  buttonStyle,
  wrapperClassName,
  children,
  onSelection,
}: OrganizationPopoverProps) => {
  const popoverRef = useRef<PopoverRef>(null);

  const choices: GroupChoice[] = [
    ...groups
      .filter((group) => !selectedGroup || group.id !== selectedGroup.id)
      .map((group) => ({ key: String(group.id), name: group.name, orgCount: group.orgs.length, group })),
    ...(selectedGroup ? [{ key: NO_GROUP_KEY, name: '-No Group-', orgCount: salesforceOrgsWithoutGroup, group: null }] : []),
  ];

  function handleSelection(key: string) {
    const choice = choices.find((candidate) => candidate.key === key);
    onSelection(choice?.group ?? null);
    // Closing returns focus to the trigger (FloatingFocusManager returnFocus)
    popoverRef.current?.close();
  }

  return (
    <Popover
      ref={popoverRef}
      classname={wrapperClassName}
      header={
        <header className="slds-popover__header">
          <h2 className="slds-text-heading_small">Select Group</h2>
        </header>
      }
      footer={
        <footer className="slds-popover__footer">
          <Link
            to={{ pathname: APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE, search: APP_ROUTES.SALESFORCE_ORG_GROUPS.SEARCH_PARAM }}
            onClick={() => popoverRef.current?.close()}
          >
            Manage Groups
          </Link>
        </footer>
      }
      content={
        <div
          css={css`
            max-height: 50vh;
          `}
        >
          <p>When you choose a group, only Salesforce Orgs within that group will be available for selection.</p>
          {/* One tab stop: ArrowUp/Down move between groups, Enter/Space choose (shared roving List) */}
          <List
            ariaLabel="Org groups"
            className="slds-dropdown_length-5 cursor-pointer"
            items={choices}
            isActive={() => false}
            getContent={(choice: GroupChoice) => ({
              key: choice.key,
              heading: choice.name,
              trailingHeader: (
                <Badge type="light" className="slds-m-left_xx-small">
                  {formatNumber(choice.orgCount)} {pluralizeFromNumber('Org', choice.orgCount)}
                </Badge>
              ),
            })}
            onSelected={handleSelection}
          />
        </div>
      }
      buttonProps={buttonProps}
      buttonStyle={buttonStyle}
    >
      {children}
    </Popover>
  );
};
