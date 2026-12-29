import type { AmbiguousRule, HistoryGap, MatchKey, ObjectSettings, WriteMode } from '@jetstream/data-migration-engine';
import {
  describeHistoryGap,
  getAllowedAmbiguousRules,
  getAmbiguousRule,
  getMatchFieldOptions,
  getOutdatedMasks,
  getUniqueMatchField,
} from '@jetstream/data-migration-engine';
import type { ListItem } from '@jetstream/types';
import { ComboboxWithItems, ConfirmationModalPromise, Grid, Icon, Pill, ScopedNotification } from '@jetstream/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { describeFieldSummary } from './migration-field-choice';
import { addHistoryKey } from './migration-target-action';
import { WRITE_MODE_ITEMS, describeObjectRules, sumCounts } from './migration-ui-utils';
import { MigrationFieldFixModal } from './MigrationFieldFixModal';
import { MigrationFieldList } from './MigrationFieldList';
import { MigrationMatchFields } from './MigrationMatchFields';
import type { MigrationRunHandle } from './useMigrationRun';

const AMBIGUOUS_ITEMS: ListItem[] = [
  { id: 'ask', value: 'ask', label: 'Ask me to choose' },
  { id: 'mostRecentlyModified', value: 'mostRecentlyModified', label: 'Use most recently modified' },
  { id: 'oldest', value: 'oldest', label: 'Use oldest' },
  { id: 'createNew', value: 'createNew', label: 'Insert new record' },
  { id: 'skip', value: 'skip', label: 'Skip record' },
];

const getFieldKey = (field: string): MatchKey => ({ kind: 'fields', fields: [field] });

interface MigrationObjectSettingsProps {
  migration: MigrationRunHandle;
  sobject: string;
  disabled: boolean;
  /** Records were written, so what is stored stays as it is */
  hasStartedWriting: boolean;
  /** Set when the user asked to be brought to this object. Each request is a new object, so asking again works. */
  focusRequest: object | null;
  /** Records the history does not know, which nobody has said may be inserted */
  historyGap?: HistoryGap;
  onInsertRest: (historyGap: HistoryGap) => void;
  onChange: (sobject: string, settings: Partial<ObjectSettings>) => void;
}

/** How one object is written: whether existing records are looked for, how they are matched and which fields are copied */
export const MigrationObjectSettings = ({
  migration,
  sobject,
  disabled,
  hasStartedWriting,
  focusRequest,
  historyGap,
  onInsertRest,
  onChange,
}: MigrationObjectSettingsProps) => {
  const [showFields, setShowFields] = useState(false);
  const [fieldToChange, setFieldToChange] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const { controller, run, sourceOrg } = migration;
  const objectPlan = controller?.plan.objects[sobject];
  const sourceDescribe = controller?.describes.source[sobject];
  const targetDescribe = controller?.describes.target[sobject];
  const maskContactDetails = !!controller?.recipe.options.maskContactDetails;

  const masks = objectPlan?.settings.masks;

  const fieldOptions = useMemo(
    () => (sourceDescribe && targetDescribe ? getMatchFieldOptions(sourceDescribe, targetDescribe, { maskContactDetails, masks }) : []),
    [sourceDescribe, targetDescribe, maskContactDetails, masks],
  );

  useEffect(() => {
    if (focusRequest) {
      containerRef.current?.scrollIntoView({ block: 'start' });
      containerRef.current?.focus({ preventScroll: true });
    }
  }, [focusRequest]);

  if (!objectPlan || !controller) {
    return null;
  }
  const { settings } = objectPlan;
  const addsHistory = controller.canMatchPreviousRun && !!sourceOrg;
  const allowedRules = getAllowedAmbiguousRules(settings.writeMode);
  const rules = describeObjectRules(settings);
  const problems = controller.plan.problems.filter((problem) => problem.sobject === sobject);

  const readAgain = sourceOrg ? 'use Edit selection to read the records again' : 'load the package again';
  const outdatedMasks = run && !hasStartedWriting ? getOutdatedMasks(objectPlan, run) : [];

  /** What is stored of a field is gone once it is excluded or masked, so nothing is lost by a slip */
  async function changeFields(change: Partial<ObjectSettings>, removesValues: boolean) {
    const confirmed =
      !removesValues ||
      hasStartedWriting ||
      (await ConfirmationModalPromise({
        header: change.masks ? 'Mask the stored values?' : 'Remove the stored values?',
        content: `The original values are removed from this device. To get them back, ${readAgain}.`,
        confirm: change.masks ? 'Mask values' : 'Exclude and remove',
      }));
    if (confirmed) {
      onChange(sobject, change);
    }
  }

  function setWriteMode(writeMode: WriteMode) {
    // Only a field that cannot repeat is a safe default. Otherwise the user chooses what identifies a record.
    const defaultKey =
      sourceDescribe && targetDescribe && getUniqueMatchField(sourceDescribe, targetDescribe, settings, maskContactDetails);
    const needsKey = writeMode !== 'create' && !settings.matchKeys.length && defaultKey;
    onChange(sobject, {
      writeMode,
      ...(needsKey ? { matchKeys: addsHistory ? addHistoryKey([getFieldKey(defaultKey.name)]) : [getFieldKey(defaultKey.name)] } : {}),
      onAmbiguous: getAmbiguousRule({ writeMode, onAmbiguous: settings.onAmbiguous }),
    });
  }

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      role="group"
      aria-label={objectPlan.label}
      className="slds-box slds-box_x-small slds-m-bottom_x-small"
      data-testid={`migration-object-${sobject}`}
    >
      <Grid gutters wrap verticalAlign="start">
        {/* The top padding matches the padding SLDS puts above a form label, so the name lines up with the labels beside it */}
        <div className="slds-col slds-size_1-of-1 slds-large-size_2-of-12 slds-p-top_xx-small">
          <strong>{objectPlan.label}</strong>
          <div className="slds-text-color_weak">{sobject}</div>
          <div className="slds-text-color_weak">{sumCounts(migration.records[sobject]).toLocaleString()} records</div>
        </div>
        <div className="slds-col slds-size_1-of-1 slds-large-size_4-of-12">
          <ComboboxWithItems
            comboboxProps={{
              label: 'Action',
              labelHelp:
                'How records are written to the target org. Insert does not check for existing records, so running it twice creates duplicates.',
              itemLength: 7,
              disabled,
              usePortal: true,
            }}
            items={WRITE_MODE_ITEMS}
            selectedItemId={settings.writeMode}
            onSelected={(item) => item && setWriteMode(item.id as WriteMode)}
          />
        </div>
        {settings.writeMode !== 'create' && (
          <div className="slds-col slds-size_1-of-1 slds-large-size_6-of-12">
            <MigrationMatchFields
              fieldOptions={fieldOptions}
              matchKeys={settings.matchKeys}
              canMatchPreviousRun={controller.canMatchPreviousRun}
              addsHistory={addsHistory}
              disabled={disabled}
              onChange={(matchKeys) => onChange(sobject, { matchKeys })}
            />
            <ComboboxWithItems
              comboboxProps={{ label: 'If multiple records match', itemLength: 7, disabled, usePortal: true }}
              items={AMBIGUOUS_ITEMS.filter(({ id }) => allowedRules.includes(id as AmbiguousRule))}
              selectedItemId={getAmbiguousRule(settings)}
              onSelected={(item) => item && onChange(sobject, { onAmbiguous: item.id as AmbiguousRule })}
            />
          </div>
        )}
      </Grid>
      {settings.writeMode !== 'create' && !settings.matchKeys.length && controller.recipe.setup?.offersSameId && (
        <ScopedNotification theme="info" className="slds-m-top_xx-small">
          Some records of this package are in the target org with the same record Id.{' '}
          <button className="slds-button" disabled={disabled} onClick={() => onChange(sobject, { matchKeys: [{ kind: 'sameId' }] })}>
            Match on the same record Id
          </button>
        </ScopedNotification>
      )}
      {historyGap && (
        <ScopedNotification theme="error" className="slds-m-top_xx-small">
          {describeHistoryGap(historyGap, objectPlan.label)}{' '}
          <button className="slds-button" disabled={disabled} onClick={() => onInsertRest(historyGap)}>
            Insert the {historyGap.missing.toLocaleString()} not migrated before
          </button>
        </ScopedNotification>
      )}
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
      {outdatedMasks.length > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_xx-small">
          {outdatedMasks.join(', ')} {outdatedMasks.length === 1 ? 'was' : 'were'} already masked another way, and will be written like
          that. To change it, {readAgain}.
        </ScopedNotification>
      )}
      {rules.length > 0 && (
        <div className="slds-m-top_xx-small" role="group" aria-label={`Changes to the values of ${objectPlan.label}`}>
          {rules.map(({ key, label, remove }) => (
            <Pill
              key={key}
              className="slds-m-right_xx-small slds-m-top_xx-small"
              title={label}
              onRemove={() => !disabled && onChange(sobject, remove(settings))}
            >
              {label}
            </Pill>
          ))}
        </div>
      )}
      <button className="slds-button slds-m-top_xx-small" onClick={() => setShowFields(!showFields)} aria-expanded={showFields}>
        {describeFieldSummary(objectPlan)}
        <Icon
          type="utility"
          icon={showFields ? 'chevrondown' : 'chevronright'}
          className="slds-button__icon slds-button__icon_right"
          omitContainer
        />
      </button>
      {showFields && (
        <MigrationFieldList
          objectPlan={objectPlan}
          sourceDescribe={sourceDescribe}
          targetDescribe={targetDescribe}
          maskContactDetails={maskContactDetails}
          fieldStats={run?.stats[sobject]?.fields ?? {}}
          readFields={run?.extract.readFields?.[sobject]}
          maskDisabledReason={hasStartedWriting ? 'Masking cannot change once records were written' : undefined}
          disabled={disabled}
          onChange={changeFields}
          onEditValues={setFieldToChange}
        />
      )}
      {fieldToChange && (
        <MigrationFieldFixModal migration={migration} sobject={sobject} field={fieldToChange} onClose={() => setFieldToChange(null)} />
      )}
    </div>
  );
};
