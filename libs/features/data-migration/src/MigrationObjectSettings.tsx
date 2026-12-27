import type { AmbiguousRule, ObjectSettings, WriteMode } from '@jetstream/data-migration-engine';
import { getAllowedAmbiguousRules, getAmbiguousRule, getMatchFieldOptions } from '@jetstream/data-migration-engine';
import type { ListItem } from '@jetstream/types';
import { ComboboxWithItems, Grid, Icon, Pill } from '@jetstream/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { WRITE_MODE_ITEMS, describeObjectRules, sumCounts } from './migration-ui-utils';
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

interface MigrationObjectSettingsProps {
  migration: MigrationRunHandle;
  sobject: string;
  disabled: boolean;
  /** Set when the user asked to be brought to this object. Each request is a new object, so asking again works. */
  focusRequest: object | null;
  onChange: (sobject: string, settings: Partial<ObjectSettings>) => void;
}

/** How one object is written: whether existing records are looked for, how they are matched and which fields are copied */
export const MigrationObjectSettings = ({ migration, sobject, disabled, focusRequest, onChange }: MigrationObjectSettingsProps) => {
  const [showFields, setShowFields] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const { controller } = migration;
  const objectPlan = controller?.plan.objects[sobject];
  const sourceDescribe = controller?.describes.source[sobject];
  const targetDescribe = controller?.describes.target[sobject];
  const maskContactDetails = !!controller?.recipe.options.maskContactDetails;

  const fieldOptions = useMemo(
    () => (sourceDescribe && targetDescribe ? getMatchFieldOptions(sourceDescribe, targetDescribe, { maskContactDetails }) : []),
    [sourceDescribe, targetDescribe, maskContactDetails],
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
  const allowedRules = getAllowedAmbiguousRules(settings.writeMode);
  const rules = describeObjectRules(settings);
  const problems = controller.plan.problems.filter((problem) => problem.sobject === sobject);

  function setWriteMode(writeMode: WriteMode) {
    // Only a field that cannot repeat is a safe default. Otherwise the user chooses what identifies a record.
    const defaultKey = fieldOptions.find(({ unique }) => unique);
    const needsKey = writeMode !== 'create' && !settings.matchKeys.length && defaultKey;
    onChange(sobject, {
      writeMode,
      ...(needsKey ? { matchKeys: [{ kind: 'fields', fields: [defaultKey.name] }] } : {}),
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
              canMatchPreviousRun={!!controller.orgs.source}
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
        {objectPlan.fields.length} of {objectPlan.fields.length + objectPlan.dropped.length} fields included
        <Icon
          type="utility"
          icon={showFields ? 'chevrondown' : 'chevronright'}
          className="slds-button__icon slds-button__icon_right"
          omitContainer
        />
      </button>
      {showFields && (
        <MigrationFieldList
          migration={migration}
          objectPlan={objectPlan}
          disabled={disabled}
          onChange={(change) => onChange(sobject, change)}
        />
      )}
    </div>
  );
};
