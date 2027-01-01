import type { LoadPreview, MigrationRecipe, RunOptions } from '@jetstream/data-migration-engine';
import { FIRST_BATCH_PAUSE_ABOVE, pausesAfterFirstBatch } from '@jetstream/data-migration-engine';
import type { ListItem } from '@jetstream/types';
import { Checkbox, ComboboxWithItems, Section } from '@jetstream/ui';
import { countChangedOptions, usesAssignmentRules } from './migration-review-utils';

const BATCH_SIZE_ITEMS: ListItem[] = [200, 100, 50, 20, 10, 1].map((size) => ({
  id: String(size),
  value: String(size),
  label: size === 1 ? '1 record' : `${size} records`,
}));

interface MigrationReviewOptionsProps {
  recipe: MigrationRecipe;
  sobjects: string[];
  preview: LoadPreview[] | null;
  /** The first batch was already written on its own, which happens once */
  firstBatchDone: boolean;
  disabled: boolean;
  onChange: (change: Partial<RunOptions>) => void;
}

export const MigrationReviewOptions = ({
  recipe: { options },
  sobjects,
  preview,
  firstBatchDone,
  disabled,
  onChange,
}: MigrationReviewOptionsProps) => {
  const changedCount = countChangedOptions(options, sobjects);
  const writes = (preview ?? []).reduce((total, { insert, update }) => total + insert + update, 0);
  const hasAssignmentRules = usesAssignmentRules(sobjects);
  const isBulkOff =
    (options.allowDuplicates || options.runAssignmentRules) &&
    options.bulkThreshold > 0 &&
    (preview ?? []).some(({ insert, update }) => insert + update >= options.bulkThreshold);
  return (
    <>
      <h3 className="slds-text-heading_small slds-m-top_medium">Options</h3>
      {!firstBatchDone && (
        <Checkbox
          id="migration-option-canary"
          label={`Pause after the first batch (up to ${options.batchSize} ${options.batchSize === 1 ? 'record' : 'records'})`}
          labelHelp={`Writes the first batch to the target org, then waits so you can check the records. On by default for more than ${FIRST_BATCH_PAUSE_ABOVE} records.`}
          checked={pausesAfterFirstBatch(options, writes)}
          disabled={disabled}
          onChange={(canary) => onChange({ canary })}
        />
      )}
      <Section
        id="migration-advanced-options"
        className="slds-m-top_x-small"
        label={changedCount ? `Advanced options (${changedCount} changed)` : 'Advanced options'}
        initialExpanded={false}
        removeFromDomOnCollapse
        noBorder
      >
        <Checkbox
          id="migration-option-orphans"
          label="Write child records even if the parent record fails"
          labelHelp="For example, insert contacts without an account if the account fails. If this is off, the contacts are blocked until the account is written."
          checked={options.writeOrphans}
          disabled={disabled}
          onChange={(writeOrphans) => onChange({ writeOrphans })}
        />
        <Checkbox
          id="migration-option-duplicates"
          label="Ignore duplicate rule alerts"
          labelHelp="Turns off the Bulk API, so large objects take longer. Rules that block duplicates still apply."
          checked={options.allowDuplicates}
          disabled={disabled}
          onChange={(allowDuplicates) => onChange({ allowDuplicates })}
        />
        {hasAssignmentRules && (
          <Checkbox
            id="migration-option-assignment"
            label="Run lead and case assignment rules"
            labelHelp="Turns off the Bulk API, so large objects take longer."
            checked={options.runAssignmentRules}
            disabled={disabled}
            onChange={(runAssignmentRules) => onChange({ runAssignmentRules })}
          />
        )}
        <Checkbox
          id="migration-option-serial"
          label="Process Bulk API batches serially"
          labelHelp="Slower, but avoids record lock errors."
          checked={options.bulkSerial}
          disabled={disabled}
          onChange={(bulkSerial) => onChange({ bulkSerial })}
        />
        <div style={{ maxWidth: '16rem' }}>
          <ComboboxWithItems
            comboboxProps={{
              label: 'Batch size',
              labelHelp:
                'Use a smaller batch size if automation in the target org hits limits, such as "Too many SOQL queries". Does not apply to the Bulk API.',
              itemLength: 7,
              disabled,
              usePortal: true,
            }}
            items={BATCH_SIZE_ITEMS}
            selectedItemId={String(options.batchSize)}
            onSelected={(item) => onChange({ batchSize: Number(item.id) })}
          />
        </div>
      </Section>
      {isBulkOff && (
        <p className="slds-text-color_weak slds-m-top_xx-small">The Bulk API is off because of these options. Large objects take longer.</p>
      )}
    </>
  );
};
