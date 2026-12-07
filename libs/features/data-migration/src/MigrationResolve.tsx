import type {
  LedgerReference,
  MatchKey,
  MigrationRecipe,
  ObjectSettings,
  ReferencePolicy,
  UnresolvedAction,
  WriteMode,
} from '@jetstream/data-migration-engine';
import { getMatchFieldOptions, getReferencePolicy, getUnsupportedReason, looksLikeId } from '@jetstream/data-migration-engine';
import type { ListItem, SalesforceOrgUi, UiTabSection } from '@jetstream/types';
import { Checkbox, ComboboxWithItems, Grid, Icon, Pill, RecordLookupCombobox, ScopedNotification, Tabs } from '@jetstream/ui';
import { useEffect, useId, useMemo, useState } from 'react';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { REFERENCE_STATE_LABELS, WRITE_MODE_ITEMS, sumCounts } from './migration-ui-utils';
import { MigrationGrid, toGridValue, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';
import type { MigrationRunHandle } from './useMigrationRun';

const MAX_REFERENCE_ROWS_SHOWN = 5000;
const SAME_ID_KEY = '$sameId';
const PREVIOUS_RUN_KEY = '$previousRun';
const NONE_KEY = '$none';
const OBJECTS_TAB_ID = 'objects';
/**
 * The field list of an object takes what is left of the window below the page header, the object's settings and
 * the field search, so it can be worked through without scrolling the page. Never less than 24rem.
 */
const FIELD_TABLE_MAX_HEIGHT = 'max(24rem, calc(100vh - 38rem))';

const UNRESOLVED_ITEMS: ListItem[] = [
  { id: 'empty', value: 'empty', label: 'Leave the lookup empty' },
  { id: 'block', value: 'block', label: 'Do not migrate records that point at them' },
  { id: 'fixed', value: 'fixed', label: 'Point them all at one record' },
  { id: 'keep', value: 'keep', label: 'Keep the Id from the source org' },
];

const USER_UNRESOLVED_ITEMS: ListItem[] = [
  { id: 'runningUser', value: 'runningUser', label: 'Make me the owner, leave other user fields empty' },
  { id: 'fixed', value: 'fixed', label: 'Use one user for all of them' },
  { id: 'empty', value: 'empty', label: 'Leave the field empty' },
  { id: 'block', value: 'block', label: 'Do not migrate records that point at them' },
];

interface MigrationResolveProps {
  migration: MigrationRunHandle;
  headerActions: HTMLElement | null;
  onContinue: () => void;
}

function keyToItemId(matchKey: MatchKey | undefined, index: number) {
  if (!matchKey) {
    return NONE_KEY;
  }
  if (matchKey.kind === 'sameId') {
    return SAME_ID_KEY;
  }
  if (matchKey.kind === 'previousRun') {
    return PREVIOUS_RUN_KEY;
  }
  return matchKey.fields[index] ?? NONE_KEY;
}

interface FieldRow {
  field: string;
  label: string;
  copied: boolean;
  reason: string;
  /** The user can exclude this copied field */
  canExclude: boolean;
  /** The user excluded this field and can include it again */
  canRestore: boolean;
}

interface ObjectSettingsRowProps {
  migration: MigrationRunHandle;
  sobject: string;
  onChange: (sobject: string, settings: Partial<ObjectSettings>) => void;
}

/** How one object is written: whether existing records are looked for, how they are matched and which fields are copied */
const ObjectSettingsRow = ({ migration, sobject, onChange }: ObjectSettingsRowProps) => {
  const [showFields, setShowFields] = useState(false);
  const [addingField, setAddingField] = useState(false);
  const controller = migration.controller;
  const objectPlan = controller?.plan.objects[sobject];
  const sourceDescribe = controller?.describes.source[sobject];
  const targetDescribe = controller?.describes.target[sobject];

  const matchItems = useMemo((): ListItem<string, { identifying: boolean } | undefined>[] => {
    if (!sourceDescribe || !targetDescribe) {
      return [];
    }
    return [
      { id: PREVIOUS_RUN_KEY, value: PREVIOUS_RUN_KEY, label: 'Records I migrated before', secondaryLabel: 'Remembered on this device' },
      { id: SAME_ID_KEY, value: SAME_ID_KEY, label: 'Same record Id', secondaryLabel: 'For sandboxes copied from the source org' },
      ...getMatchFieldOptions(sourceDescribe, targetDescribe).map(({ name, label, identifying }) => ({
        id: name,
        value: name,
        label: `${label} (${name})`,
        secondaryLabel: identifying ? 'Identifies a record' : undefined,
        meta: { identifying },
      })),
    ];
  }, [sourceDescribe, targetDescribe]);

  const excludableItems = useMemo(
    (): ListItem[] =>
      (objectPlan?.fields ?? [])
        // A field the target needs a value for cannot be excluded without every record being rejected
        .filter(({ required }) => !required)
        .map(({ source, label }) => ({ id: source, value: source, label: `${label} (${source})` }))
        .sort((itemA, itemB) => itemA.label.localeCompare(itemB.label)),
    [objectPlan],
  );

  if (!objectPlan || !controller) {
    return null;
  }
  const { settings } = objectPlan;
  const copiedFieldNames = new Set(objectPlan.fields.map(({ source }) => source));
  // A recipe that lists the only fields to copy excludes every other field that could have been copied
  const excludedFields =
    settings.fields.mode === 'allExcept'
      ? settings.fields.names
      : objectPlan.stagedFields.filter(({ source }) => !copiedFieldNames.has(source)).map(({ source }) => source);

  /** Excludes a field or includes it again, in whichever way the recipe lists its fields */
  function setFieldExcluded(fieldName: string, excluded: boolean) {
    const { mode, names } = settings.fields;
    const others = names.filter((name) => name !== fieldName);
    // "All except" names the excluded fields, "only" names the copied ones
    const isNamed = mode === 'allExcept' ? excluded : !excluded;
    onChange(sobject, { fields: { mode, names: isNamed ? [...others, fieldName] : others } });
  }

  const fieldStats = migration.run?.stats[sobject]?.fields ?? {};
  const copiedRows: FieldRow[] = objectPlan.fields.map(({ source, label, required }) => ({
    field: source,
    label,
    copied: true,
    reason: required ? 'Required by the target org' : '',
    canExclude: !required,
    canRestore: false,
  }));
  const notCopiedRows: FieldRow[] = objectPlan.dropped
    .map(({ field, label, reason }) => ({
      field,
      label,
      copied: false,
      reason,
      canExclude: false,
      canRestore: excludedFields.includes(field),
    }))
    // What the user excluded comes first, since those are the rows they can change
    .sort((rowA, rowB) => Number(rowB.canRestore) - Number(rowA.canRestore));
  const allRows = [...copiedRows, ...notCopiedRows].sort((rowA, rowB) => rowA.label.localeCompare(rowB.label));

  function fieldTable(rows: FieldRow[]) {
    if (!rows.length) {
      return <p className="slds-text-color_weak">No fields.</p>;
    }
    return (
      <div style={{ maxHeight: FIELD_TABLE_MAX_HEIGHT, overflowY: 'auto' }}>
        {/* Fixed column widths, so the columns stay put when a tab with longer or shorter reasons is shown */}
        <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-no-row-hover slds-table_fixed-layout">
          <thead>
            <tr>
              <th scope="col" style={{ width: '32%' }}>
                Field
              </th>
              <th scope="col" style={{ width: '5rem' }}>
                Copied
              </th>
              <th scope="col" className="slds-text-align_right" style={{ width: '11rem' }}>
                Records with a value
              </th>
              <th scope="col">Why</th>
              <th scope="col" style={{ width: '7rem' }}>
                <span className="slds-assistive-text">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ field, label, copied, reason, canExclude, canRestore }) => (
              <tr key={field}>
                <th scope="row" className="slds-cell-wrap">
                  {label} <span className="slds-text-color_weak">({field})</span>
                </th>
                <td>{copied ? 'Yes' : 'No'}</td>
                <td className="slds-text-align_right">{(fieldStats[field]?.nonNull ?? 0).toLocaleString()}</td>
                <td className="slds-cell-wrap">{reason}</td>
                <td className="slds-text-align_right">
                  {canExclude && (
                    <button className="slds-button" onClick={() => setFieldExcluded(field, true)}>
                      Exclude
                    </button>
                  )}
                  {canRestore && (
                    <button className="slds-button" onClick={() => setFieldExcluded(field, false)}>
                      Include
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  // Only the first match key is edited here. A recipe written by hand may list more, tried when the first finds nothing.
  const [firstKey, ...fallbackKeys] = settings.matchKeys;
  const matchFields = firstKey?.kind === 'fields' ? firstKey.fields : [];
  // The fields after the first, plus an empty slot while the user is adding one
  const additionalSlots: (string | null)[] = [...matchFields.slice(1), ...(addingField ? [null] : [])];
  const staged = sumCounts(migration.records[sobject]);
  const problems = controller.plan.problems.filter((problem) => problem.sobject === sobject);

  function setFirstKey(itemId: string | undefined) {
    if (!itemId || itemId === NONE_KEY) {
      onChange(sobject, { matchKeys: [] });
    } else if (itemId === SAME_ID_KEY) {
      onChange(sobject, { matchKeys: [{ kind: 'sameId' }, ...fallbackKeys.filter(({ kind }) => kind !== 'sameId')] });
    } else if (itemId === PREVIOUS_RUN_KEY) {
      onChange(sobject, { matchKeys: [{ kind: 'previousRun' }, ...fallbackKeys.filter(({ kind }) => kind !== 'previousRun')] });
    } else {
      // Changing the first field keeps the others
      onChange(sobject, {
        matchKeys: [{ kind: 'fields', fields: [itemId, ...matchFields.slice(1).filter((name) => name !== itemId)] }, ...fallbackKeys],
      });
    }
  }

  /** Sets, replaces or (with null) removes one of the fields after the first. The last slot may be one not chosen yet. */
  function setAdditionalField(index: number, fieldName: string | null) {
    setAddingField(false);
    if (firstKey?.kind !== 'fields') {
      return;
    }
    const additional = firstKey.fields.slice(1);
    if (fieldName) {
      additional[index] = fieldName;
    } else {
      additional.splice(index, 1);
    }
    onChange(sobject, { matchKeys: [{ kind: 'fields', fields: [firstKey.fields[0], ...additional] }, ...fallbackKeys] });
  }

  function setWriteMode(writeMode: WriteMode) {
    // Looking for existing records needs something to look for them by: default to the name
    const defaultKey = matchItems.find(({ meta }) => meta?.identifying);
    const needsKey = writeMode !== 'create' && !settings.matchKeys.length && defaultKey;
    onChange(sobject, { writeMode, ...(needsKey ? { matchKeys: [{ kind: 'fields', fields: [defaultKey.id] }] } : {}) });
  }

  return (
    <div className="slds-box slds-box_x-small slds-m-bottom_x-small" data-testid={`migration-object-${sobject}`}>
      <Grid gutters wrap verticalAlign="start">
        {/* The top padding matches the padding SLDS puts above a form label, so the name lines up with the labels beside it */}
        <div className="slds-col slds-size_1-of-1 slds-large-size_2-of-12 slds-p-top_xx-small">
          <strong>{objectPlan.label}</strong>
          <div className="slds-text-color_weak">{sobject}</div>
          <div className="slds-text-color_weak">{staged.toLocaleString()} records</div>
        </div>
        <div className="slds-col slds-size_1-of-1 slds-large-size_4-of-12">
          <ComboboxWithItems
            comboboxProps={{
              label: 'If the record already exists in the target',
              labelHelp:
                'What happens to a record that is already in the target org. Always creating a new record skips the check, so running the same migration twice creates duplicates.',
              itemLength: 7,
              usePortal: true,
            }}
            items={WRITE_MODE_ITEMS}
            selectedItemId={settings.writeMode}
            onSelected={(item) => item && setWriteMode(item.id as WriteMode)}
          />
        </div>
        {settings.writeMode !== 'create' && (
          <>
            <div className="slds-col slds-size_1-of-1 slds-large-size_6-of-12">
              <ComboboxWithItems
                comboboxProps={{
                  label: 'Match existing records on',
                  labelHelp:
                    'A record in the target org is the same record when every field listed here has the same value. One field is usual, such as the name or an external Id. Add more when a single field is not unique, for example last name and email.',
                  itemLength: 7,
                  isRequired: true,
                  usePortal: true,
                }}
                items={matchItems.filter(({ id }) => !matchFields.slice(1).includes(id))}
                selectedItemId={keyToItemId(firstKey, 0)}
                onSelected={(item) => setFirstKey(item?.id)}
              />
              {/* Further fields stack under the first without a label of their own */}
              {additionalSlots.map((fieldName, i) => (
                <Grid key={fieldName ?? 'new'} verticalAlign="center" className="slds-m-top_xx-small">
                  <div className="slds-grow">
                    <ComboboxWithItems
                      comboboxProps={{
                        label: `Match field ${i + 2}`,
                        hideLabel: true,
                        placeholder: 'Select a field',
                        itemLength: 7,
                        usePortal: true,
                      }}
                      items={matchItems.filter(
                        ({ id }) => id !== SAME_ID_KEY && id !== PREVIOUS_RUN_KEY && (id === fieldName || !matchFields.includes(id)),
                      )}
                      selectedItemId={fieldName}
                      onSelected={(item) => item && setAdditionalField(i, item.id)}
                    />
                  </div>
                  <button
                    className="slds-button slds-button_icon slds-button_icon-border slds-m-left_xx-small"
                    title="Remove this field"
                    onClick={() => setAdditionalField(i, null)}
                  >
                    <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
                    <span className="slds-assistive-text">Remove match field {i + 2}</span>
                  </button>
                </Grid>
              ))}
              {firstKey?.kind === 'fields' && !addingField && (
                <button className="slds-button slds-m-top_xx-small" onClick={() => setAddingField(true)}>
                  <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
                  Add field
                </button>
              )}
            </div>
          </>
        )}
      </Grid>
      {problems.map(({ severity, message }) => (
        <p
          key={message}
          className={severity === 'error' ? 'slds-text-color_error slds-m-top_xx-small' : 'slds-text-color_weak slds-m-top_xx-small'}
        >
          <Icon
            type="utility"
            icon={severity === 'error' ? 'error' : 'info'}
            className="slds-icon slds-icon_xx-small slds-icon-text-default slds-m-right_xx-small"
            omitContainer
          />
          {message}
        </p>
      ))}
      <button className="slds-button slds-m-top_xx-small" onClick={() => setShowFields(!showFields)} aria-expanded={showFields}>
        {objectPlan.fields.length} fields copied, {objectPlan.dropped.length} not copied
        <Icon
          type="utility"
          icon={showFields ? 'chevrondown' : 'chevronright'}
          className="slds-button__icon slds-button__icon_right"
          omitContainer
        />
      </button>
      {showFields && (
        <div className="slds-m-top_xx-small">
          <div className="slds-m-top_x-small" style={{ maxWidth: '32rem' }}>
            <ComboboxWithItems
              comboboxProps={{
                label: 'Exclude fields',
                placeholder: 'Search for a field to exclude',
                itemLength: 7,
                usePortal: true,
              }}
              items={excludableItems}
              selectedItemId={null}
              onSelected={(item) => item && setFieldExcluded(item.id, true)}
            />
          </div>
          {excludedFields.length > 0 && (
            <div className="slds-m-top_xx-small" role="group" aria-label={`Fields of ${sobject} excluded by you`}>
              {excludedFields.map((fieldName) => (
                <Pill
                  key={fieldName}
                  className="slds-m-right_xx-small slds-m-top_xx-small"
                  title={fieldName}
                  onRemove={() => setFieldExcluded(fieldName, false)}
                >
                  {fieldName}
                </Pill>
              ))}
            </div>
          )}
          <Tabs
            initialActiveId="copied"
            tabs={[
              { id: 'copied', title: `Copied (${copiedRows.length})`, content: fieldTable(copiedRows) },
              { id: 'notCopied', title: `Not copied (${notCopiedRows.length})`, content: fieldTable(notCopiedRows) },
              { id: 'all', title: `All fields (${allRows.length})`, content: fieldTable(allRows) },
            ]}
          />
        </div>
      )}
    </div>
  );
};

interface TargetRecordPickerProps {
  org: SalesforceOrgUi | null;
  sobject: string;
  label: string;
  value: string;
  disabled: boolean;
  onChange: (targetId: string) => void;
}

/** Finds a record in the target org by name, or takes a pasted Id. Falls back to an Id field when the object is not known. */
const TargetRecordPicker = ({ org, sobject, label, value, disabled, onChange }: TargetRecordPickerProps) => {
  const inputId = useId();
  if (!org || sobject === 'Unknown') {
    return (
      <>
        <label className="slds-form-element__label" htmlFor={inputId}>
          {label}
        </label>
        <input
          id={inputId}
          className="slds-input"
          placeholder="Target record Id"
          disabled={disabled}
          value={value}
          onChange={(event) => onChange(event.target.value.trim())}
        />
      </>
    );
  }
  return (
    <RecordLookupCombobox
      // The combobox remembers the object it was first shown for
      key={sobject}
      org={org}
      sobjects={[sobject]}
      allowManualMode
      comboboxProps={{
        label,
        disabled,
        placeholder: `Search ${sobject} by name or Id`,
        usePortal: true,
        onClear: () => onChange(''),
      }}
      manualModeInputProps={{ placeholder: `Enter ${sobject} Id`, disabled }}
      value={value}
      onChange={(targetId) => onChange(targetId ?? '')}
    />
  );
};

interface ReferencesPanelProps {
  migration: MigrationRunHandle;
  sobject: string;
  disabled: boolean;
  onPolicyChange: (sobject: string, policy: Partial<ReferencePolicy>) => void;
  onUsersChange: (users: Partial<MigrationRecipe['users']>) => void;
}

const REFERENCE_COLUMNS: MigrationGridColumn[] = [
  { key: 'identity', label: 'Record in the source', width: 280 },
  { key: 'state', label: 'In the target', width: 140 },
  { key: 'target', label: 'Target record', width: 260, recordIn: 'target', recordIdKey: 'targetId' },
  { key: 'method', label: 'Found by', width: 160 },
  { key: 'usedBy', label: 'Used by', width: 320 },
  { key: 'sourceId', label: 'Source Id', width: 180, recordIn: 'source' },
];

function toReferenceRow(reference: LedgerReference): MigrationGridRow {
  const { identity } = reference;
  const name = identity.Username ?? identity.Name ?? identity.DeveloperName ?? '';
  return {
    _key: reference.sourceId,
    identity: toGridValue(name || reference.sourceId),
    state: REFERENCE_STATE_LABELS[reference.state],
    target: reference.targetId ? `${reference.targetLabel ?? ''} ${reference.targetId}`.trim() : '',
    method: reference.matchedBy ?? '',
    usedBy: Object.entries(reference.usedBy)
      .map(([field, count]) => `${field} (${count.toLocaleString()})`)
      .join(', '),
    sourceId: reference.sourceId,
    targetId: reference.targetId ?? '',
  };
}

/** The records of one object that are pointed at but not migrated: how each was found, and what to do with the rest */
const ReferencesPanel = ({ migration, sobject, disabled, onPolicyChange, onUsersChange }: ReferencesPanelProps) => {
  const { db, controller, revision, runStage } = migration;
  const [rows, setRows] = useState<MigrationGridRow[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [targetId, setTargetId] = useState('');
  const recipe = controller?.recipe;
  const policy = recipe ? getReferencePolicy(recipe, sobject) : null;
  const isUser = sobject === 'User';
  const counts = migration.references[sobject] ?? {};
  const canBringAlong = !!migration.sourceOrg && !getUnsupportedReason(sobject) && sobject !== 'Unknown';

  useEffect(() => {
    let cancelled = false;
    const loaded: LedgerReference[] = [];
    db?.iterateReferences({ sobject }, async (references) => {
      references.forEach((reference) => loaded.length < MAX_REFERENCE_ROWS_SHOWN * 4 && loaded.push(reference));
    }).then(() => {
      if (!cancelled) {
        // Records that still need attention come first when the list is cut off
        loaded.sort((referenceA, referenceB) => Number(referenceA.state === 'resolved') - Number(referenceB.state === 'resolved'));
        setTruncated(loaded.length > MAX_REFERENCE_ROWS_SHOWN);
        setRows(loaded.slice(0, MAX_REFERENCE_ROWS_SHOWN).map(toReferenceRow));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [db, sobject, revision]);

  if (!policy || !recipe || !controller) {
    return null;
  }

  async function applyOverride(target: string | null) {
    const sourceIds = Array.from(selectedKeys);
    await runStage('Saving your choice', async (activeController) => {
      for (const sourceId of sourceIds) {
        await activeController.overrideReference(sourceId, target ? { id: target } : null);
      }
      if (!target) {
        await activeController.resolve([sobject]);
      }
    });
    setSelectedKeys(new Set());
    setTargetId('');
  }

  const notFound = (counts.unresolved ?? 0) + (counts.ambiguous ?? 0) + (counts.inactive ?? 0);
  return (
    <div data-testid={`migration-references-${sobject}`}>
      <p>
        <strong>{(counts.resolved ?? 0).toLocaleString()}</strong> found in the target org, <strong>{notFound.toLocaleString()}</strong> not
        found
        {counts.inactive ? ` (${counts.inactive.toLocaleString()} are inactive users)` : ''}.
      </p>
      <Grid gutters wrap verticalAlign="end" className="slds-m-top_x-small">
        {isUser ? (
          <>
            <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
              <ComboboxWithItems
                comboboxProps={{ label: 'When a user is not found', itemLength: 5, disabled, usePortal: true }}
                items={USER_UNRESOLVED_ITEMS}
                selectedItemId={recipe.users.onUnresolved}
                onSelected={(item) => item && onUsersChange({ onUnresolved: item.id as MigrationRecipe['users']['onUnresolved'] })}
              />
            </div>
            {recipe.users.onUnresolved === 'fixed' && (
              <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
                <TargetRecordPicker
                  org={migration.targetOrg}
                  sobject="User"
                  label="User in the target org"
                  value={recipe.users.fixedTargetId ?? ''}
                  disabled={disabled}
                  onChange={(fixedTargetId) => onUsersChange({ fixedTargetId: fixedTargetId || undefined })}
                />
              </div>
            )}
            {/* The row is bottom-aligned for the dropdowns, and the padding centres the shorter checkbox on them */}
            <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3 slds-p-bottom_x-small">
              <Checkbox
                id="migration-inactive-users"
                label="Assign records to inactive users"
                labelHelp="Your user in the target org needs the Update Records with Inactive Owners permission. Without it, Salesforce rejects records owned by an inactive user."
                checked={recipe.users.onInactive === 'keep'}
                disabled={disabled}
                onChange={(checked) => onUsersChange({ onInactive: checked ? 'keep' : 'treatAsUnresolved' })}
              />
            </div>
          </>
        ) : (
          <>
            <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
              <ComboboxWithItems
                comboboxProps={{ label: 'When a record is not found', itemLength: 5, disabled, usePortal: true }}
                items={UNRESOLVED_ITEMS}
                selectedItemId={policy.onUnresolved}
                onSelected={(item) => item && onPolicyChange(sobject, { onUnresolved: item.id as UnresolvedAction })}
              />
            </div>
            {policy.onUnresolved === 'fixed' && (
              <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
                <TargetRecordPicker
                  org={migration.targetOrg}
                  sobject={sobject}
                  label={`${sobject} record in the target org`}
                  value={policy.fixedTargetId ?? ''}
                  disabled={disabled}
                  onChange={(fixedTargetId) => onPolicyChange(sobject, { fixedTargetId: fixedTargetId || undefined })}
                />
              </div>
            )}
            {canBringAlong && (
              <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
                <button
                  className="slds-button slds-button_neutral"
                  disabled={disabled}
                  title={`Reads every ${sobject} record listed here from the source org and migrates it. ${sobject} moves to the Objects tab.`}
                  onClick={() => onPolicyChange(sobject, { mode: 'bringAlong' })}
                >
                  Add {sobject} to the migration
                </button>
              </div>
            )}
          </>
        )}
      </Grid>

      <Grid gutters verticalAlign="end" className="slds-m-top_small slds-m-bottom_x-small">
        <div className="slds-col slds-grow">
          <TargetRecordPicker
            org={migration.targetOrg}
            sobject={sobject}
            label="Target record for the selected rows"
            value={targetId}
            disabled={disabled || !selectedKeys.size}
            onChange={setTargetId}
          />
        </div>
        <div className="slds-col slds-grow-none">
          <button
            className="slds-button slds-button_neutral"
            disabled={disabled || !selectedKeys.size || !looksLikeId(targetId)}
            onClick={() => applyOverride(targetId)}
          >
            Use for {selectedKeys.size} selected
          </button>
          <button className="slds-button slds-button_neutral" disabled={disabled || !selectedKeys.size} onClick={() => applyOverride(null)}>
            Clear my choice
          </button>
        </div>
      </Grid>
      {truncated && (
        <p className="slds-text-color_weak slds-m-bottom_xx-small">
          Showing the first {MAX_REFERENCE_ROWS_SHOWN.toLocaleString()}, records that were not found first. Download the package to see them
          all.
        </p>
      )}
      <MigrationGrid
        columns={REFERENCE_COLUMNS}
        sourceOrg={migration.sourceOrg}
        targetOrg={migration.targetOrg}
        rows={rows}
        height="20rem"
        fillPage
        // Each of these adds or removes a row of controls above the grid
        fillPageKey={`${isUser ? recipe.users.onUnresolved : policy.onUnresolved}-${truncated}`}
        selectedKeys={selectedKeys}
        onSelectedKeysChange={setSelectedKeys}
      />
    </div>
  );
};

/**
 * Stage 2: after the records are read. The user decides how each object is written and what happens to every lookup
 * that points outside the migration. Nothing here writes to the target org.
 */
export const MigrationResolve = ({ migration, headerActions, onContinue }: MigrationResolveProps) => {
  const { controller, references, busy, runStage, updateRecipe } = migration;
  const disabled = !!busy;
  const [activeTabId, setActiveTabId] = useState(OBJECTS_TAB_ID);

  const referenceObjects = useMemo(
    () =>
      Object.keys(references).sort(
        (objectA, objectB) => Number(objectB === 'User') - Number(objectA === 'User') || objectA.localeCompare(objectB),
      ),
    [references],
  );

  if (!controller) {
    return null;
  }
  const { recipe, plan } = controller;
  // An object that could not be planned at all has no row of its own below, so its error is shown here
  const errors = plan.problems.filter(({ severity, sobject }) => severity === 'error' && (!sobject || !plan.order.includes(sobject)));

  // Changes are given as a function of the recipe they are applied to, so two made in quick succession both land
  function changeObject(sobject: string, settings: Partial<ObjectSettings>) {
    updateRecipe((current) => ({ ...current, objects: { ...current.objects, [sobject]: { ...current.objects[sobject], ...settings } } }));
  }

  async function changePolicy(sobject: string, policy: Partial<ReferencePolicy>) {
    await updateRecipe((current) => ({
      ...current,
      references: {
        ...current.references,
        [sobject]: { ...getReferencePolicy(current, sobject), ...current.references[sobject], ...policy },
      },
    }));
    if (policy.mode === 'bringAlong') {
      // The scope grew, so the new records are read and everything they point at is resolved in turn
      await runStage(`Reading ${sobject} records`, (activeController) => activeController.extractMore());
    }
  }

  function changeUsers(users: Partial<MigrationRecipe['users']>) {
    updateRecipe((current) => ({ ...current, users: { ...current.users, ...users } }));
  }

  const unresolvedTotal = Object.values(references).reduce(
    (total, counts) => total + (counts.unresolved ?? 0) + (counts.ambiguous ?? 0) + (counts.inactive ?? 0),
    0,
  );
  const hasErrors = plan.problems.some(({ severity }) => severity === 'error');

  const tabs: UiTabSection[] = [
    {
      id: OBJECTS_TAB_ID,
      title: `Objects (${plan.order.length})`,
      content: (
        <div>
          <p className="slds-text-color_weak slds-m-bottom_x-small">
            Objects are written in this order so that a record exists before anything points at it. Lookups that go the other way are filled
            in afterwards.
          </p>
          {plan.order.map((sobject) => (
            <ObjectSettingsRow key={sobject} migration={migration} sobject={sobject} onChange={changeObject} />
          ))}
        </div>
      ),
    },
    ...referenceObjects.map((sobject): UiTabSection => ({
      id: `reference-${sobject}`,
      title: `${sobject === 'User' ? 'Users' : sobject} (${sumReferenceCounts(references[sobject])})`,
      content: (
        <ReferencesPanel
          // The tabs render in one place, so without a key the selected rows and chosen record carry over between objects
          key={sobject}
          migration={migration}
          sobject={sobject}
          disabled={disabled}
          onPolicyChange={changePolicy}
          onUsersChange={changeUsers}
        />
      ),
    })),
  ];

  return (
    <div className="slds-p-around_medium" data-testid="migration-resolve">
      {errors.map(({ message }) => (
        <ScopedNotification key={message} theme="error" className="slds-m-bottom_x-small">
          {message}
        </ScopedNotification>
      ))}
      <ScopedNotification theme={unresolvedTotal ? 'warning' : 'success'} className="slds-m-bottom_small">
        {referenceObjects.length === 0
          ? 'These records do not point at anything outside the migration.'
          : unresolvedTotal
            ? `${unresolvedTotal.toLocaleString()} records that the migrated records point at were not found in the target org. Use the tabs below to decide what happens to them.`
            : 'Every record that the migrated records point at was found in the target org.'}
      </ScopedNotification>
      <Tabs
        position="vertical"
        tabs={tabs}
        // A tab goes away when its object is added to the migration, which would leave an empty panel behind
        initialActiveId={tabs.some(({ id }) => id === activeTabId) ? activeTabId : OBJECTS_TAB_ID}
        onChange={setActiveTabId}
      />
      <HeaderActionsPortal container={headerActions}>
        <button
          className="slds-button slds-button_neutral"
          disabled={disabled}
          title="Look for the records in the target org again, for example after creating missing users or records there"
          onClick={() => runStage('Finding records in the target org', (activeController) => activeController.resolve())}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
          Find again
        </button>
        <button className="slds-button slds-button_brand" disabled={disabled || hasErrors} onClick={onContinue}>
          Continue to review
          <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" omitContainer />
        </button>
      </HeaderActionsPortal>
    </div>
  );
};

function sumReferenceCounts(counts: MigrationRunHandle['references'][string] | undefined) {
  return Object.values(counts ?? {})
    .reduce((total, count) => total + (count ?? 0), 0)
    .toLocaleString();
}
