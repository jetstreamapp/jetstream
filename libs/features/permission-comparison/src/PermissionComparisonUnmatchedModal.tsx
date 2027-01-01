import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { formatNumber, getOrgType } from '@jetstream/shared/ui-utils';
import { getErrorMessage, multiWordObjectFilter, pluralizeFromNumber } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { Badge, Checkbox, CopyToClipboard, Grid, GridCol, Modal, ScopedNotification, SearchInput, Tooltip } from '@jetstream/ui';
import { ConfirmPageChange } from '@jetstream/ui-core';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { FunctionComponent, ReactNode, useMemo, useState } from 'react';
import { canCreateInTarget, CreateMissingPermissionSetResult, createMissingPermissionSets } from './utils/create-missing-permission-sets';
import type { AmbiguousPermissionSet, PermissionSetMatchResult, UnmatchedPermissionSet } from './utils/permission-comparison-types';

export interface PermissionComparisonUnmatchedModalProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  unmatched: Pick<PermissionSetMatchResult, 'sourceOnly' | 'targetOnly' | 'ambiguous'>;
  /** Some profiles are not visible to the connected user, so a profile without a match may exist after all */
  hasHiddenProfiles: boolean;
  /** Keys of the permission sets that now exist in the target too */
  onCreated: (keys: string[]) => void;
  onClose: () => void;
}

const FILTER_FIELDS: ('label' | 'name')[] = ['label', 'name'];

function filterItems(items: UnmatchedPermissionSet[], filterText: string): UnmatchedPermissionSet[] {
  return filterText ? items.filter(multiWordObjectFilter(FILTER_FIELDS, filterText)) : items;
}

function getCopyText(items: UnmatchedPermissionSet[]): string {
  return [
    ['Type', 'Label', 'API Name'],
    ...items.map(({ type, label, name }) => [type === 'Profile' ? 'Profile' : 'Permission Set', label, name]),
  ]
    .map((columns) => columns.join('\t'))
    .join('\n');
}

/** Says which org has the duplicates, which is where they have to be renamed */
function getAmbiguousLabel({ label, type, sourceCount, targetCount }: AmbiguousPermissionSet, sourceLabel: string, targetLabel: string) {
  const typeLabel = type === 'Profile' ? 'profile' : 'permission set';
  return `${label} (${typeLabel}, ${formatNumber(sourceCount)} in ${sourceLabel}, ${formatNumber(targetCount)} in ${targetLabel})`;
}

interface UnmatchedListProps {
  heading: string;
  items: UnmatchedPermissionSet[];
  totalCount: number;
  description?: string;
  renderItem?: (item: UnmatchedPermissionSet, content: ReactNode) => ReactNode;
}

const UnmatchedList: FunctionComponent<UnmatchedListProps> = ({ heading, items, totalCount, description, renderItem }) => (
  <div>
    <Grid verticalAlign="center" className="slds-m-bottom_x-small">
      <h3 className="slds-text-heading_small">
        {heading} ({items.length === totalCount ? formatNumber(totalCount) : `${formatNumber(items.length)} of ${formatNumber(totalCount)}`}
        )
      </h3>
      {items.length > 0 && <CopyToClipboard className="slds-m-left_x-small" content={getCopyText(items)} />}
    </Grid>
    {description && <p className="slds-text-body_small slds-text-color_weak slds-m-bottom_x-small">{description}</p>}
    {!items.length && <p className="slds-text-color_weak">{totalCount ? 'No matches' : 'None'}</p>}
    <ul
      className="slds-has-dividers_bottom-space"
      css={css`
        max-height: 45vh;
        overflow-y: auto;
      `}
    >
      {items.map((item) => {
        const content = (
          <>
            <div className="slds-truncate" title={item.label}>
              {item.label}
            </div>
            <div className="slds-text-body_small slds-text-color_weak slds-truncate" title={item.name}>
              {item.type === 'Profile' ? 'Profile' : `Permission Set • ${item.name}`}
            </div>
          </>
        );
        return (
          <li key={item.key} className="slds-item">
            {renderItem ? renderItem(item, content) : content}
          </li>
        );
      })}
    </ul>
  </div>
);

/**
 * Lists the profiles and permission sets that could not be paired up, and creates missing permission sets in the target so
 * their permissions can be compared and applied like any other.
 */
export const PermissionComparisonUnmatchedModal: FunctionComponent<PermissionComparisonUnmatchedModalProps> = ({
  sourceOrg,
  targetOrg,
  unmatched: { sourceOnly, targetOnly, ambiguous },
  hasHiddenProfiles,
  onCreated,
  onClose,
}) => {
  const deployAccess = useOperationAccess('metadata.deploy');
  const [filterText, setFilterText] = useState('');
  const [chosenKeys, setChosenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [creating, setCreating] = useState(false);
  const [createdCount, setCreatedCount] = useState(0);
  const [results, setResults] = useState<CreateMissingPermissionSetResult[] | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const filteredSourceOnly = useMemo(() => filterItems(sourceOnly, filterText), [sourceOnly, filterText]);
  const filteredTargetOnly = useMemo(() => filterItems(targetOnly, filterText), [targetOnly, filterText]);
  const chosenItems = useMemo(
    () => sourceOnly.filter((item) => chosenKeys.has(item.key) && canCreateInTarget(item)),
    [sourceOnly, chosenKeys],
  );
  const hasCreatableItems = useMemo(() => sourceOnly.some(canCreateInTarget), [sourceOnly]);
  const listedKeys = useMemo(() => new Set(filteredSourceOnly.map(({ key }) => key)), [filteredSourceOnly]);
  const hiddenChosenCount = chosenItems.filter(({ key }) => !listedKeys.has(key)).length;
  const targetIsProduction = getOrgType(targetOrg) === 'Production';

  const createdResults = results?.filter(({ success }) => success) || [];
  const failedResults = results?.filter(({ success }) => !success) || [];

  function handleToggle(key: string, checked: boolean) {
    setChosenKeys((previousKeys) => {
      const nextKeys = new Set(previousKeys);
      if (checked) {
        nextKeys.add(key);
      } else {
        nextKeys.delete(key);
      }
      return nextKeys;
    });
  }

  async function handleCreate() {
    setCreating(true);
    setCreatedCount(0);
    setResults(null);
    setErrorMessage(null);
    try {
      const nextResults = await createMissingPermissionSets(sourceOrg, targetOrg, chosenItems, setCreatedCount);
      const createdKeys = nextResults.filter(({ success }) => success).map(({ key }) => key);
      setResults(nextResults);
      // Failed ones stay checked, so they can be tried again
      setChosenKeys((previousKeys) => new Set(Array.from(previousKeys).filter((key) => !createdKeys.includes(key))));
      if (createdKeys.length) {
        onCreated(createdKeys);
      }
    } catch (ex) {
      // Only what is read before the first one is created can throw, each creation reports its own error
      logger.warn('[PERMISSION COMPARISON] unable to create permission sets', ex);
      setErrorMessage(getErrorMessage(ex));
    } finally {
      setCreating(false);
    }
  }

  const renderSourceItem = (item: UnmatchedPermissionSet, content: ReactNode) =>
    canCreateInTarget(item) ? (
      <Checkbox
        id={`permission-comparison-create-${item.key}`}
        checked={chosenKeys.has(item.key)}
        disabled={creating || !deployAccess.allowed}
        label={content}
        onChange={(checked) => handleToggle(item.key, checked)}
      />
    ) : (
      content
    );

  return (
    <Modal
      header="Only in One Org"
      tagline="Profiles are matched by name and permission sets by API name. These have no match, so they cannot be compared."
      size="md"
      closeDisabled={creating}
      closeOnEsc={!creating}
      closeOnBackdropClick={!creating}
      footer={
        <>
          <button type="button" className="slds-button slds-button_neutral" disabled={creating} onClick={onClose}>
            Close
          </button>
          {hasCreatableItems && (
            <Tooltip
              content={
                deployAccess.deniedReason ?? (chosenItems.length ? null : `Check the permission sets to create in ${targetOrg.label}`)
              }
            >
              <button
                type="button"
                className="slds-button slds-button_brand slds-m-left_x-small"
                disabled={creating || !chosenItems.length || !deployAccess.allowed}
                onClick={handleCreate}
              >
                {creating
                  ? `Creating (${formatNumber(createdCount)} of ${formatNumber(chosenItems.length)})`
                  : `Create ${chosenItems.length ? `${formatNumber(chosenItems.length)} ` : ''}Empty ${pluralizeFromNumber('Permission Set', chosenItems.length)}`}
              </button>
            </Tooltip>
          )}
        </>
      }
      onClose={onClose}
    >
      {/* Leaving would not stop the remaining ones from being created, it would only hide the result */}
      <ConfirmPageChange actionInProgress={creating} />
      {errorMessage && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          No permission sets were created. {errorMessage}
        </ScopedNotification>
      )}
      {createdResults.length > 0 && (
        <ScopedNotification theme="success" className="slds-m-bottom_small">
          {formatNumber(createdResults.length)} {pluralizeFromNumber('permission set', createdResults.length)} created in {targetOrg.label}.{' '}
          {createdResults.length === 1 ? 'It has' : 'They have'} no permissions yet, and will be selected once the lists are refreshed.
          Close this and compare to choose which permissions to add.
        </ScopedNotification>
      )}
      {failedResults.length > 0 && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          These could not be created:
          <ul className="slds-list_dotted">
            {failedResults.map(({ key, label, error }) => (
              <li key={key}>
                <strong>{label}</strong>: {error}
              </li>
            ))}
          </ul>
        </ScopedNotification>
      )}
      {hasHiddenProfiles && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          Your user cannot see every profile in at least one of the orgs, so a profile listed here may exist in both.
        </ScopedNotification>
      )}
      {ambiguous.length > 0 && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          These names are used more than once in one org, so they cannot be matched:
          <ul className="slds-list_dotted">
            {ambiguous.map((item) => (
              <li key={item.key}>{getAmbiguousLabel(item, sourceOrg.label, targetOrg.label)}</li>
            ))}
          </ul>
        </ScopedNotification>
      )}
      {hasCreatableItems && deployAccess.allowed && (
        <p className="slds-m-bottom_small">
          Check permission sets to create them, without any permissions, in <strong>{targetOrg.label}</strong> ({targetOrg.username}).{' '}
          {targetIsProduction && <Badge type="warning">Production</Badge>} They are created right away.
          {hiddenChosenCount > 0 && ` ${formatNumber(hiddenChosenCount)} checked and hidden by the filter.`}
        </p>
      )}
      <div className="slds-m-bottom_small">
        <SearchInput id="permission-comparison-unmatched-filter" placeholder="Filter by name or API name..." onChange={setFilterText} />
      </div>
      <Grid gutters wrap>
        <GridCol size={12} sizeMedium={6}>
          <UnmatchedList
            heading={`Only in ${sourceOrg.label}`}
            items={filteredSourceOnly}
            totalCount={sourceOnly.length}
            description={
              sourceOnly.length && !sourceOnly.every(canCreateInTarget)
                ? 'Profiles and permission sets from a package or Salesforce cannot be created here.'
                : undefined
            }
            renderItem={renderSourceItem}
          />
        </GridCol>
        <GridCol size={12} sizeMedium={6}>
          <UnmatchedList
            heading={`Only in ${targetOrg.label}`}
            items={filteredTargetOnly}
            totalCount={targetOnly.length}
            description={
              targetOnly.some(canCreateInTarget)
                ? `To create permission sets from this list in ${sourceOrg.label}, close this and swap the source and target.`
                : undefined
            }
          />
        </GridCol>
      </Grid>
    </Modal>
  );
};
