import type { LedgerReference, MigrationRecipe, ReferencePolicy, UnresolvedAction } from '@jetstream/data-migration-engine';
import {
  getNameField,
  getReferenceMatchOptions,
  getReferencePolicy,
  getUnsupportedReason,
  looksLikeId,
} from '@jetstream/data-migration-engine';
import type { DescribeSObjectResult, ListItem, SalesforceOrgUi } from '@jetstream/types';
import { Checkbox, ComboboxWithItems, ConfirmationModalPromise, Grid, RecordLookupCombobox } from '@jetstream/ui';
import { useEffect, useId, useRef, useState } from 'react';
import {
  countOpenReferences,
  countReferences,
  getReferenceLabel,
  isFixedRecordMissing,
  OPEN_REFERENCE_STATES,
} from './migration-attention';
import { REFERENCE_STATE_LABELS } from './migration-ui-utils';
import { MigrationGrid, toGridValue, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';
import { ROWS_PER_LOAD, ShowMoreRows } from './ShowMoreRows';
import type { MigrationRunHandle } from './useMigrationRun';
import { useStepFocus } from './useStepFocus';

/** Tall enough for the record picker, so the grid does not move when the first row is selected */
const MATCH_TOOLBAR_MIN_HEIGHT = '3.75rem';

const UNRESOLVED_ITEMS: ListItem[] = [
  { id: 'empty', value: 'empty', label: 'Leave lookup blank' },
  { id: 'block', value: 'block', label: 'Block records with this lookup' },
  { id: 'fixed', value: 'fixed', label: 'Use one record for all' },
  { id: 'keep', value: 'keep', label: 'Keep source Id' },
];

/** A record type of another object or the source org is never valid, and one for all of them hides the difference */
const RECORD_TYPE_UNRESOLVED_ITEMS: ListItem[] = [
  { id: 'empty', value: 'empty', label: 'Use default record type' },
  { id: 'block', value: 'block', label: 'Block records with this record type' },
];

const USER_UNRESOLVED_ITEMS: ListItem[] = [
  { id: 'fixed', value: 'fixed', label: 'Use one user for all' },
  { id: 'empty', value: 'empty', label: 'Leave field blank' },
  { id: 'block', value: 'block', label: 'Block records with this user' },
];

const REFERENCE_COLUMNS: MigrationGridColumn[] = [
  { key: 'identity', label: 'Source record', width: 220 },
  { key: 'state', label: 'Status', width: 140 },
  { key: 'target', label: 'Target record', width: 340, recordIn: 'target', recordIdKey: 'targetId' },
  { key: 'method', label: 'Matched on', width: 160 },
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
    target: reference.targetId
      ? `${reference.targetLabel ?? ''} ${reference.targetId}`.trim()
      : reference.candidateTargetIds?.length
        ? `One of ${reference.candidateTargetIds.join(', ')}`
        : '',
    method: reference.matchedBy ?? '',
    usedBy: Object.entries(reference.usedBy)
      .map(([field, count]) => `${field} (${count.toLocaleString()})`)
      .join(', '),
    sourceId: reference.sourceId,
    targetId: reference.targetId ?? '',
    isMatchedByHand: reference.method === 'override' ? 'true' : '',
  };
}

interface TargetRecordPickerProps {
  org: SalesforceOrgUi | null;
  sobject: string;
  label: string;
  value: string;
  disabled: boolean;
  errorMessage?: string | null;
  /** The name is only known for a record that was picked */
  onChange: (targetId: string, name?: string) => void;
}

/** Finds a record in the target org by name, or takes a pasted Id. Falls back to an Id field when the object is not known. */
const TargetRecordPicker = ({ org, sobject, label, value, disabled, errorMessage, onChange }: TargetRecordPickerProps) => {
  const inputId = useId();
  if (!org || sobject === 'Unknown') {
    return (
      <div className={errorMessage ? 'slds-form-element slds-has-error' : 'slds-form-element'}>
        <label className="slds-form-element__label" htmlFor={inputId}>
          {label}
        </label>
        <input
          id={inputId}
          className="slds-input"
          placeholder="Target record Id"
          disabled={disabled}
          aria-invalid={!!errorMessage || undefined}
          aria-describedby={errorMessage ? `${inputId}-error` : undefined}
          value={value}
          onChange={(event) => onChange(event.target.value.trim())}
        />
        {errorMessage && (
          <div id={`${inputId}-error`} className="slds-form-element__help">
            {errorMessage}
          </div>
        )}
      </div>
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
        placeholder: `Search ${getReferenceLabel(sobject)} by name or Id`,
        usePortal: true,
        hasError: !!errorMessage,
        errorMessage,
        errorMessageId: `${inputId}-error`,
        onClear: () => onChange(''),
      }}
      manualModeInputProps={{ placeholder: `Enter ${getReferenceLabel(sobject)} Id`, disabled }}
      value={value}
      onChange={(targetId, record) => onChange(targetId?.trim() ?? '', record && record.label !== record.id ? record.label : undefined)}
    />
  );
};

interface FixedRecordPickerProps extends Omit<TargetRecordPickerProps, 'onChange' | 'errorMessage'> {
  /** Records depend on the choice, so leaving it open is an error */
  isMissing: boolean;
  onSave: (targetId: string | undefined) => void;
}

/** The record used for every lookup that was not found. An Id that is still being typed is not saved. */
const FixedRecordPicker = ({ value, isMissing, onSave, ...pickerProps }: FixedRecordPickerProps) => {
  const [draft, setDraft] = useState(value);
  const isIncomplete = !!draft && !looksLikeId(draft);

  function changeDraft(targetId: string) {
    setDraft(targetId);
    const nextValue = looksLikeId(targetId) ? targetId : '';
    if (nextValue !== value) {
      onSave(nextValue || undefined);
    }
  }

  return (
    <TargetRecordPicker
      {...pickerProps}
      value={draft}
      errorMessage={
        isIncomplete
          ? 'Enter a 15 or 18 character Id.'
          : isMissing
            ? `Select a ${pickerProps.sobject === 'User' ? 'user' : 'record'} to continue.`
            : null
      }
      onChange={changeDraft}
    />
  );
};

/** Objects that are found by more than one field, in an order that is fixed */
const FIXED_MATCHING_OBJECTS = new Set(['User', 'Group', 'RecordType', 'PricebookEntry', 'Unknown']);
const DEFAULT_MATCH = '$default';
const CUSTOM_MATCH = '$custom';

interface MatchFieldPickerProps {
  migration: MigrationRunHandle;
  sobject: string;
  matchFields: string[];
  disabled: boolean;
  onChange: (matchFields: string[]) => void;
}

/** The field that identifies the records of an object in both orgs, which is the name until another one is selected */
const MatchFieldPicker = ({ migration, sobject, matchFields, disabled, onChange }: MatchFieldPickerProps) => {
  const { controller, sourceOrg } = migration;
  const [describes, setDescribes] = useState<{ source: DescribeSObjectResult | null; target: DescribeSObjectResult | null } | null>(null);

  useEffect(() => {
    let cancelled = false;
    controller?.describeReference(sobject).then((result) => !cancelled && setDescribes(result));
    return () => {
      cancelled = true;
    };
  }, [controller, sobject]);

  const nameField = describes?.target && getNameField(describes.target);
  const options = describes?.source && describes.target ? getReferenceMatchOptions(describes.source, describes.target) : [];
  const nameLabel = describes?.target?.fields.find(({ name }) => name === nameField)?.label ?? 'Name';
  const [onlyField] = matchFields;
  const isListed = matchFields.length === 1 && options.some(({ name }) => name === onlyField && name !== nameField);
  const isDefault = !matchFields.length || (matchFields.length === 1 && onlyField === nameField);
  const items: ListItem[] = [
    { id: DEFAULT_MATCH, value: DEFAULT_MATCH, label: `${nameLabel} (default)` },
    ...(!isDefault && !isListed ? [{ id: CUSTOM_MATCH, value: CUSTOM_MATCH, label: matchFields.join(' + ') }] : []),
    ...options
      .filter(({ name }) => name !== nameField)
      .map(({ name, label, unique }) => ({ id: name, value: name, label: `${label} (${name})${unique ? ', unique' : ''}` })),
  ];

  return (
    <ComboboxWithItems
      comboboxProps={{
        label: 'Match on',
        labelHelp: sourceOrg
          ? 'Records are matched when this field has the same value in both orgs. Records you matched yourself are kept.'
          : 'The source org has to be connected to match on another field.',
        itemLength: 7,
        disabled: disabled || !sourceOrg,
        usePortal: true,
      }}
      items={items}
      selectedItemId={isDefault ? DEFAULT_MATCH : isListed ? onlyField : CUSTOM_MATCH}
      onSelected={(item) => {
        if (item && item.id !== CUSTOM_MATCH) {
          onChange(item.id === DEFAULT_MATCH ? [] : [item.id]);
        }
      }}
    />
  );
};

interface MigrationReferencesProps {
  migration: MigrationRunHandle;
  sobject: string;
  disabled: boolean;
  hasStartedWriting: boolean;
  /** Objects a copied lookup needs a record of. Null while that is not known. */
  neededReferences: ReadonlySet<string> | null;
  /** Why no object can be added to the migration right now */
  addDisabledReason: string | null;
  /** The action the object would get when it is added, and what that does. `found` is how many exist in the target. */
  onDescribeAdding: (found: number) => Promise<{ action: string; consequence: string }>;
  /** Set when the user asked to be brought here. Each request is a new object, so asking again works. */
  focusRequest: object | null;
  onPolicyChange: (sobject: string, policy: Partial<ReferencePolicy>) => void;
  onUsersChange: (users: Partial<MigrationRecipe['users']>) => void;
}

/** The records of one object that are looked up to but not migrated: how each was found, and what to do with the rest */
export const MigrationReferences = ({
  migration,
  sobject,
  disabled,
  hasStartedWriting,
  neededReferences,
  addDisabledReason,
  onDescribeAdding,
  focusRequest,
  onPolicyChange,
  onUsersChange,
}: MigrationReferencesProps) => {
  const { db, controller, revision, runStage, sourceOrg, targetOrg } = migration;
  const [rows, setRows] = useState<MigrationGridRow[]>([]);
  const [rowLimit, setRowLimit] = useState(ROWS_PER_LOAD);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [chosen, setChosen] = useState<{ id: string; label?: string }>({ id: '' });
  const containerRef = useRef<HTMLDivElement>(null);
  const { focusWhenLost } = useStepFocus();
  const addReasonId = useId();

  useEffect(() => {
    if (focusRequest) {
      containerRef.current?.scrollIntoView({ block: 'start' });
      containerRef.current?.focus({ preventScroll: true });
    }
  }, [focusRequest]);

  useEffect(() => {
    let cancelled = false;
    const loaded: LedgerReference[] = [];
    const collect = async (references: LedgerReference[]) => {
      loaded.push(...references.slice(0, rowLimit - loaded.length));
    };
    (async () => {
      // Two passes, so a record that needs attention is never the one that is cut off
      await db?.iterateReferences({ sobject, states: OPEN_REFERENCE_STATES }, collect);
      if (loaded.length < rowLimit) {
        await db?.iterateReferences({ sobject, states: ['resolved'] }, collect);
      }
      if (!cancelled) {
        setRows(loaded.map(toReferenceRow));
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [db, sobject, revision, rowLimit]);

  if (!controller) {
    return null;
  }
  const { recipe } = controller;
  const policy = getReferencePolicy(recipe, sobject);
  const counts = migration.references[sobject];
  const isUser = sobject === 'User';
  const label = getReferenceLabel(sobject);
  const total = countReferences(counts);
  const notFound = countOpenReferences(recipe, sobject, counts);
  const isMissing = isFixedRecordMissing(recipe, sobject, counts, neededReferences);
  const isAdded = policy.mode === 'bringAlong';
  const canBringAlong = !!sourceOrg && !isAdded && !hasStartedWriting && !getUnsupportedReason(sobject) && sobject !== 'Unknown';
  const matchedByHand = rows.filter(({ _key, isMatchedByHand }) => isMatchedByHand && selectedKeys.has(_key)).map(({ _key }) => _key);
  const runningUserItems = [
    {
      id: 'runningUser',
      value: 'runningUser',
      label: `Set owner to ${targetOrg?.username ?? 'me'}, leave other user fields blank`,
    },
    ...USER_UNRESOLVED_ITEMS,
  ];

  async function saveMatches(sourceIds: string[], target: { id: string; label?: string } | null) {
    const saved = await runStage(target ? 'Saving matches' : 'Resetting matches', async (activeController) => {
      for (const sourceId of sourceIds) {
        await activeController.overrideReference(sourceId, target);
      }
      if (!target) {
        await activeController.resolve([sobject]);
      }
    });
    // Kept when it failed, so the user can correct the Id without selecting the rows again
    if (saved) {
      setSelectedKeys(new Set());
      setChosen({ id: '' });
    }
    // The button is disabled while it saves, and gone once the rows are no longer selected
    focusWhenLost(containerRef);
  }

  async function addToMigration() {
    const { action, consequence } = await onDescribeAdding(total - notFound);
    const confirmed = await ConfirmationModalPromise({
      header: `Add ${label} to the migration?`,
      content: (
        <>
          <p>
            Reads all {total.toLocaleString()} {label} records listed here, and the records they look up to.
          </p>
          <p className="slds-m-top_x-small">
            <strong>Action: {action}</strong> {consequence}
          </p>
          <p className="slds-m-top_x-small">To remove {label} later, use Edit selection.</p>
        </>
      ),
      confirm: `Add ${total.toLocaleString()} records`,
    });
    if (confirmed) {
      onPolicyChange(sobject, { mode: 'bringAlong' });
    }
  }

  return (
    <div ref={containerRef} tabIndex={-1} role="group" aria-label={`${label} lookups`} data-testid={`migration-references-${sobject}`}>
      <p>
        {label} records that migrated records look up to. They are matched to the target org, not migrated.
        <br />
        <strong>{(total - notFound).toLocaleString()}</strong> found, <strong>{notFound.toLocaleString()}</strong> not found
        {counts?.inactive ? ` (${counts.inactive.toLocaleString()} inactive ${counts.inactive === 1 ? 'user' : 'users'})` : ''}
        {(isUser ? recipe.users.onUnresolved : policy.onUnresolved) !== 'block' &&
          (isUser || sobject === 'Group' || sobject === 'RecordType') && (
            <>
              <br />
              {isUser ? 'If a user is not found or inactive' : 'If one is not found'}, the choice below is for new records. Existing records
              keep the {isUser ? 'users' : sobject === 'Group' ? 'queues and groups' : 'record types'} they have. A target record you select
              in the list{isUser ? ', and assigning records to inactive users,' : ''} applies to existing records too.
            </>
          )}
      </p>
      <Grid gutters wrap verticalAlign="start" className="slds-m-top_x-small">
        {isUser ? (
          <>
            <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
              <ComboboxWithItems
                comboboxProps={{ label: 'If a user is not found or inactive', itemLength: 5, disabled, usePortal: true }}
                items={runningUserItems}
                selectedItemId={recipe.users.onUnresolved}
                onSelected={(item) => item && onUsersChange({ onUnresolved: item.id as MigrationRecipe['users']['onUnresolved'] })}
              />
            </div>
            {recipe.users.onUnresolved === 'fixed' && (
              <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
                <FixedRecordPicker
                  org={targetOrg}
                  sobject="User"
                  label="User in the target org"
                  value={recipe.users.fixedTargetId ?? ''}
                  isMissing={isMissing}
                  disabled={disabled}
                  onSave={(fixedTargetId) => onUsersChange({ fixedTargetId })}
                />
              </div>
            )}
            {/* The top padding is the height of a form label, which lines the checkbox up with the dropdowns */}
            <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3 slds-p-top_large">
              <Checkbox
                id="migration-inactive-users"
                label="Assign records to inactive users"
                labelHelp="Requires the Update Records with Inactive Owners permission in the target org."
                checked={recipe.users.onInactive === 'keep'}
                disabled={disabled}
                onChange={(checked) => onUsersChange({ onInactive: checked ? 'keep' : 'treatAsUnresolved' })}
              />
            </div>
          </>
        ) : (
          <>
            {!FIXED_MATCHING_OBJECTS.has(sobject) && (
              <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
                <MatchFieldPicker
                  migration={migration}
                  sobject={sobject}
                  matchFields={policy.matchFields}
                  disabled={disabled}
                  onChange={(matchFields) => onPolicyChange(sobject, { matchFields })}
                />
              </div>
            )}
            <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
              <ComboboxWithItems
                comboboxProps={{
                  label: 'If a record is not found',
                  labelHelp:
                    sobject === 'RecordType'
                      ? null
                      : 'Keep source Id only works when the target org is a sandbox created from the source org.',
                  itemLength: 5,
                  disabled,
                  usePortal: true,
                }}
                items={sobject === 'RecordType' ? RECORD_TYPE_UNRESOLVED_ITEMS : UNRESOLVED_ITEMS}
                selectedItemId={policy.onUnresolved}
                onSelected={(item) => item && onPolicyChange(sobject, { onUnresolved: item.id as UnresolvedAction })}
              />
            </div>
            {policy.onUnresolved === 'fixed' && (
              <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
                <FixedRecordPicker
                  org={targetOrg}
                  sobject={sobject}
                  label={`${label} record in the target org`}
                  value={policy.fixedTargetId ?? ''}
                  isMissing={isMissing}
                  disabled={disabled}
                  onSave={(fixedTargetId) => onPolicyChange(sobject, { fixedTargetId })}
                />
              </div>
            )}
            {canBringAlong && (
              <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3 slds-p-top_large">
                <button
                  className="slds-button slds-button_neutral"
                  disabled={disabled || !!addDisabledReason}
                  title={`Migrate these ${label} records instead of matching them`}
                  aria-describedby={addDisabledReason ? addReasonId : undefined}
                  onClick={addToMigration}
                >
                  Add {label} to the migration
                </button>
                {addDisabledReason && (
                  <p id={addReasonId} className="slds-text-color_weak">
                    {addDisabledReason}
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </Grid>

      <div className="slds-m-vertical_x-small" style={{ minHeight: MATCH_TOOLBAR_MIN_HEIGHT }}>
        {selectedKeys.size > 0 ? (
          <Grid gutters verticalAlign="end">
            <div className="slds-col slds-grow">
              <TargetRecordPicker
                org={targetOrg}
                sobject={sobject}
                label="Target record for the selected rows"
                value={chosen.id}
                disabled={disabled}
                onChange={(id, name) => setChosen({ id, label: name })}
              />
            </div>
            <div className="slds-col slds-grow-none">
              <button
                className="slds-button slds-button_neutral"
                disabled={disabled || !looksLikeId(chosen.id)}
                onClick={() => saveMatches(Array.from(selectedKeys), chosen)}
              >
                Use for {selectedKeys.size.toLocaleString()} selected
              </button>
              <button
                className="slds-button slds-button_neutral"
                disabled={disabled || !matchedByHand.length}
                title={
                  matchedByHand.length
                    ? 'Remove the target record you selected and match automatically'
                    : 'None of the selected rows were matched by you'
                }
                onClick={() => saveMatches(matchedByHand, null)}
              >
                Reset match
              </button>
            </div>
          </Grid>
        ) : (
          <p className="slds-text-color_weak slds-p-top_large">Select rows to choose their target record.</p>
        )}
      </div>
      <ShowMoreRows shown={rows.length} total={total} onShowMore={() => setRowLimit((limit) => limit + ROWS_PER_LOAD)} />
      <MigrationGrid
        columns={REFERENCE_COLUMNS}
        sourceOrg={sourceOrg}
        targetOrg={targetOrg}
        rows={rows}
        height="20rem"
        fillPage
        // Each of these changes the height of the controls above the grid
        fillPageKey={`${isUser ? recipe.users.onUnresolved : policy.onUnresolved}-${isMissing}-${rows.length < total}`}
        selectedKeys={selectedKeys}
        onSelectedKeysChange={setSelectedKeys}
      />
    </div>
  );
};
