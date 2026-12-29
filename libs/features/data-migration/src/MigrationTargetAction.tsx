import type {
  DescribeMap,
  MigrationRecipe,
  ObjectActionStatus,
  ObjectSettings,
  OrgRelation,
  TargetAction,
} from '@jetstream/data-migration-engine';
import {
  getMatchFieldOptions,
  getObjectSettings,
  getRefreshSettings,
  isActionFilledIn,
  isMatchedOnHistoryOnly,
} from '@jetstream/data-migration-engine';
import type { ListItem } from '@jetstream/types';
import { Checkbox, ComboboxWithItems, Grid, Radio, RadioGroup, ScopedNotification } from '@jetstream/ui';
import { describeMatchKeys, describeNotUnique } from './migration-target-action';
import { WRITE_MODE_ITEMS } from './migration-ui-utils';

const INSERT_ID = '$insert';

type WriteSettings = Pick<ObjectSettings, 'writeMode' | 'matchKeys'>;

interface MigrationTargetActionProps {
  /** Null until the user has answered */
  action: TargetAction | null;
  /** The answer was filled in, because the target is a sandbox of the source */
  isProposed: boolean;
  sourceLabel: string;
  targetLabel: string;
  relation: OrgRelation;
  useSameId: boolean;
  /** Object -> records migrated between the two orgs before */
  historyCounts: Record<string, number>;
  /** Null until objects are selected */
  recipe: MigrationRecipe | null;
  sobjects: string[];
  statuses: Record<string, ObjectActionStatus>;
  /** Objects whose own action came with the recipe or the migration that is edited */
  presetObjects: string[];
  isEditing: boolean;
  sourceDescribes: DescribeMap;
  targetDescribes: DescribeMap;
  /** Objects whose fields could not be read from one of the orgs */
  failedObjects: string[];
  disabled: boolean;
  getObjectLabel: (sobject: string) => string;
  onRetryFields: () => void;
  onActionChange: (action: TargetAction) => void;
  onUseSameIdChange: (useSameId: boolean) => void;
  /** Null lets the object follow the answer for the whole migration again */
  onObjectChange: (sobject: string, settings: WriteSettings | null) => void;
}

const getWriteModeLabel = (writeMode: ObjectSettings['writeMode']) =>
  WRITE_MODE_ITEMS.find(({ id }) => id === writeMode)?.label.split(':')[0] ?? writeMode;

/**
 * Asks what should happen in the target before anything is read, and shows how existing records are recognized. Only
 * objects nothing reliable is known for need a choice of their own.
 */
export const MigrationTargetAction = ({
  action,
  isProposed,
  sourceLabel,
  targetLabel,
  relation,
  useSameId,
  historyCounts,
  recipe,
  sobjects,
  statuses,
  presetObjects,
  isEditing,
  sourceDescribes,
  targetDescribes,
  failedObjects,
  disabled,
  getObjectLabel,
  onRetryFields,
  onActionChange,
  onUseSameIdChange,
  onObjectChange,
}: MigrationTargetActionProps) => {
  const migrated = sobjects.filter((sobject) => historyCounts[sobject]);
  const migratedText = migrated.map((sobject) => `${getObjectLabel(sobject)} (${historyCounts[sobject].toLocaleString()})`).join(', ');
  const isAnswered = !!action || (sobjects.length > 0 && sobjects.every((sobject) => statuses[sobject] === 'own'));
  const createsCopies = action === 'create' && sobjects.some((sobject) => statuses[sobject] === 'filledIn');

  function renderObject(sobject: string) {
    const status = statuses[sobject];
    if (!recipe || !status || (status === 'filledIn' && action !== 'refresh')) {
      return null;
    }
    const { writeMode, matchKeys, masks } = getObjectSettings(recipe, sobject);
    const label = getObjectLabel(sobject);
    const isPreset = presetObjects.includes(sobject);
    const source = sourceDescribes[sobject];
    const target = targetDescribes[sobject];
    const options =
      source && target ? getMatchFieldOptions(source, target, { maskContactDetails: recipe.options.maskContactDetails, masks }) : [];
    const [firstKey] = matchKeys;
    const matchFields = writeMode !== 'create' && firstKey?.kind === 'fields' ? firstKey.fields : [];
    const isNotUnique =
      !!source && !!target && matchFields.length > 0 && !options.some(({ name, unique }) => unique && matchFields.includes(name));
    const isFailed = failedObjects.includes(sobject);
    const resetButton = recipe.objects[sobject]?.writeMode && !isActionFilledIn(recipe, sobject) && (
      <button
        className="slds-button"
        disabled={disabled}
        aria-label={`Reset the action of ${label}`}
        onClick={() => onObjectChange(sobject, null)}
      >
        Reset
      </button>
    );
    if (status === 'filledIn' || (status === 'own' && isPreset)) {
      return (
        <li key={sobject} className="slds-m-top_xx-small">
          <strong>{label}</strong>: {getWriteModeLabel(writeMode)}
          {writeMode !== 'create' && `, matched on ${describeMatchKeys(matchKeys)}`}
          {isPreset && (
            <>
              . <span className="slds-text-color_weak">{isEditing ? 'Has its own action.' : 'Uses the settings of the recipe.'}</span>{' '}
              {resetButton}
            </>
          )}
          {isNotUnique && <p className="slds-text-color_error">{describeNotUnique(matchFields)}</p>}
          {isMatchedOnHistoryOnly({ writeMode, matchKeys }) && (
            <p className="slds-text-color_weak">
              If some of the records were not migrated before, you choose what happens to them after reading.
            </p>
          )}
        </li>
      );
    }
    const items: ListItem[] = [
      { id: INSERT_ID, value: INSERT_ID, label: 'Insert: always insert new records' },
      ...options.map(({ name, label: fieldLabel, unique }) => ({
        id: name,
        value: name,
        label: `${fieldLabel} (${name})`,
        secondaryLabel: unique ? 'Unique' : 'Not unique',
      })),
    ];
    return (
      <li key={sobject} className="slds-m-top_x-small">
        <div className="slds-size_1-of-1 slds-large-size_1-of-3">
          <ComboboxWithItems
            comboboxProps={{
              label: `Match ${label} on`,
              labelHelp: 'What identifies an existing record. More fields can be added in the Match step.',
              placeholder: 'Select a field, or Insert',
              itemLength: 7,
              isRequired: true,
              hasError: status === 'noKey' || status === 'maskedKey',
              disabled,
              usePortal: true,
            }}
            items={items}
            selectedItemId={status === 'maskedKey' ? null : writeMode === 'create' ? INSERT_ID : (matchFields[0] ?? null)}
            onSelected={(item) =>
              item &&
              onObjectChange(
                sobject,
                item.id === INSERT_ID ? { writeMode: 'create', matchKeys: [] } : getRefreshSettings(target, [item.id]),
              )
            }
          />
        </div>
        {resetButton}
        {isFailed && (
          <p className="slds-text-color_error">
            The fields of {label} could not be read.{' '}
            <button className="slds-button" disabled={disabled} aria-label={`Read the fields of ${label} again`} onClick={onRetryFields}>
              Try again
            </button>
          </p>
        )}
        {status === 'noKey' && !isFailed && source && target && (
          <p className="slds-text-color_weak">No unique field was found for {label}. Choose what identifies an existing record.</p>
        )}
        {status === 'maskedKey' && (
          <p className="slds-text-color_error">
            {matchFields.join(' + ')} is masked, so it finds no existing records. Choose another field, or turn off masking for it.
          </p>
        )}
        {status === 'own' && isNotUnique && <p className="slds-text-color_error">{describeNotUnique(matchFields)}</p>}
      </li>
    );
  }

  return (
    <div className="slds-m-top_medium" data-testid="migration-target-action">
      <RadioGroup label="What should happen in the target?" required={!isAnswered} className="slds-m-bottom_xx-small">
        <Grid vertical>
          <Radio
            name="migration-target-action"
            value="create"
            label="Create new copies (Insert): always insert new records"
            checked={action === 'create'}
            disabled={disabled}
            onChange={() => onActionChange('create')}
          />
          <Radio
            name="migration-target-action"
            value="refresh"
            label="Refresh records that already exist (Upsert): update the matches, insert the rest"
            checked={action === 'refresh'}
            disabled={disabled}
            onChange={() => onActionChange('refresh')}
          />
        </Grid>
      </RadioGroup>
      {relation === 'sandboxOfSource' && action !== 'create' && (
        <p data-testid="migration-lineage">
          {targetLabel} is a sandbox of {sourceLabel}, so copied records have the same Id in both.{' '}
          {isProposed && 'Refresh was selected for you. '}
          Records created after the copy are matched on previous migrations from this device.
        </p>
      )}
      {relation === 'sharedOrigin' && action === 'refresh' && (
        <Checkbox
          id="migration-same-id"
          label="Match on the same record Id"
          labelHelp="Both orgs have records of the same production org. Records copied from it have the same Id in both."
          checked={useSameId}
          disabled={disabled}
          onChange={onUseSameIdChange}
        />
      )}
      {!action && migrated.length > 0 && (
        <p className="slds-text-color_weak" data-testid="migration-history">
          Migrated between these orgs before: {migratedText}. Refresh updates those records instead of copying them again.
        </p>
      )}
      {createsCopies && (migrated.length > 0 || relation === 'sandboxOfSource') && (
        <ScopedNotification theme="warning" className="slds-m-vertical_x-small">
          {relation === 'sandboxOfSource' && (
            <p>
              {targetLabel} is a sandbox of {sourceLabel} and may already have these records. Copies are created next to them.
            </p>
          )}
          {migrated.length > 0 && (
            <p>Migrated between these orgs before: {migratedText}. If they are selected again, copies are created again.</p>
          )}
        </ScopedNotification>
      )}
      {isAnswered || Object.values(statuses).some((status) => status !== 'filledIn') ? (
        <ul data-testid="migration-target-objects">{sobjects.map(renderObject)}</ul>
      ) : null}
    </div>
  );
};
