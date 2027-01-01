import { forgetDroppedConstant, looksLikeId } from '@jetstream/data-migration-engine';
import { ComboboxWithItems, Modal, Radio, RadioGroup, ScopedNotification } from '@jetstream/ui';
import { useId, useMemo, useState } from 'react';
import { applyFieldChoice, getFieldChoice, type FieldChoice } from './migration-field-choice';
import type { MigrationRunHandle } from './useMigrationRun';

const BLANK_VALUE = '$blank';
const KEEP_VALUE = '$keep';
const MAX_VALUES_SHOWN = 50;
const NUMERIC_TYPES = ['int', 'double', 'long', 'currency', 'percent'];
const BOOLEAN_ITEMS = [
  { id: 'true', value: 'true', label: 'True' },
  { id: 'false', value: 'false', label: 'False' },
];

export interface FieldToFix {
  sobject: string;
  /** Name of the field in the target org, or in the source when it is not copied */
  field: string;
  /** Source values the target is known to reject. They are listed first. */
  rejectedValues?: string[];
}

interface MigrationFieldFixModalProps extends FieldToFix {
  migration: MigrationRunHandle;
  onClose: () => void;
  /** Called once the change is stored */
  onSaved?: () => void;
}

/** Turns what was typed into the type the field takes. Null when it cannot be one. */
function parseFixedValue(type: string, text: string): string | number | boolean | null {
  if (type === 'boolean') {
    return text ? text === 'true' : null;
  }
  if (NUMERIC_TYPES.includes(type)) {
    const parsed = Number(text);
    return text.trim() && Number.isFinite(parsed) ? parsed : null;
  }
  if (type === 'reference') {
    return looksLikeId(text.trim()) ? text.trim() : null;
  }
  return text.trim() ? text : null;
}

/**
 * What happens to one field: copied, left out, copied with other values, or set to one value on every record. Opened
 * from a warning on the review, an error after writing, or a field row.
 */
export const MigrationFieldFixModal = ({
  migration,
  sobject,
  field: fieldName,
  rejectedValues = [],
  onClose,
  onSaved,
}: MigrationFieldFixModalProps) => {
  const { controller, run, updateRecipe, error } = migration;
  const radioName = useId();
  const objectPlan = controller?.plan.objects[sobject];
  // The candidates hold every field that could be copied, so one that is excluded or replaced now is found as well
  const candidate =
    objectPlan?.candidateFields.find(({ target }) => target === fieldName) ??
    objectPlan?.candidateFields.find(({ source }) => source === fieldName);
  const names = { source: candidate?.source ?? fieldName, target: candidate?.target ?? fieldName };
  const targetField = controller?.describes.target[sobject]?.fields.find(({ name }) => name === names.target);
  const readFields = run?.extract.readFields?.[sobject];
  const canCopy = !!candidate && (!readFields || readFields.includes(names.source));

  const picklistItems = useMemo(
    () =>
      (targetField?.picklistValues ?? [])
        .filter(({ active }) => active)
        .map(({ value, label }) => ({ id: value, value, label: label && label !== value ? `${label} (${value})` : value })),
    [targetField],
  );
  const currentChoice = objectPlan ? getFieldChoice(objectPlan.settings, names) : null;
  const currentValues = currentChoice?.kind === 'replace' ? currentChoice.values : {};
  const counts = run?.stats[sobject]?.fields[names.source]?.values ?? {};
  const sourceValues = Array.from(new Set([...rejectedValues, ...Object.keys(currentValues), ...Object.keys(counts)])).slice(
    0,
    MAX_VALUES_SHOWN,
  );
  const canReplace = canCopy && sourceValues.length > 0 && (picklistItems.length > 0 || currentChoice?.kind === 'replace');
  const canSetFixedValue = !!targetField && (targetField.createable || targetField.updateable);

  const [kind, setKind] = useState<FieldChoice['kind']>(() => {
    if (rejectedValues.length && canReplace && currentChoice?.kind === 'copy') {
      return 'replace';
    }
    // A field with nothing to copy can only be given a value
    return !candidate && canSetFixedValue ? 'fixed' : (currentChoice?.kind ?? 'copy');
  });
  const [valueMap, setValueMap] = useState<Record<string, string>>(currentValues);
  const [fixedValue, setFixedValue] = useState(() => (currentChoice?.kind === 'fixed' ? String(currentChoice.value ?? '') : ''));
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  if (!controller || !objectPlan || !currentChoice) {
    return null;
  }

  const isRequired = !!candidate?.required;
  const parsedValue = parseFixedValue(targetField?.type ?? 'string', fixedValue);
  const fixedItems = targetField?.type === 'boolean' ? BOOLEAN_ITEMS : picklistItems.length ? picklistItems : null;
  const options: { kind: FieldChoice['kind']; label: string; disabled: boolean }[] = [
    ...(candidate
      ? [{ kind: 'copy' as const, label: canCopy ? 'Copy as is' : 'Copy as is (not read from the source)', disabled: !canCopy }]
      : []),
    ...(canReplace ? [{ kind: 'replace' as const, label: 'Replace values', disabled: false }] : []),
    ...(canSetFixedValue ? [{ kind: 'fixed' as const, label: 'Fixed value for all records', disabled: false }] : []),
    // Without a source field, this is how a fixed value is taken away again
    ...(candidate || currentChoice.kind === 'fixed'
      ? [
          {
            kind: 'exclude' as const,
            label: isRequired ? 'Exclude field (required in the target org)' : candidate ? 'Exclude field' : 'No value',
            disabled: isRequired,
          },
        ]
      : []),
  ];
  const isValid = options.some((option) => option.kind === kind && !option.disabled) && (kind !== 'fixed' || parsedValue !== null);

  async function save() {
    const choice: FieldChoice =
      kind === 'fixed' ? { kind, value: parsedValue } : kind === 'replace' ? { kind, values: valueMap } : { kind };
    const { settings } = objectPlan as NonNullable<typeof objectPlan>;
    setSaving(true);
    setSaveFailed(false);
    const saved = await updateRecipe((current) => ({
      ...current,
      objects: {
        ...current.objects,
        [sobject]: { ...current.objects[sobject], ...applyFieldChoice({ ...settings, ...current.objects[sobject] }, names, choice) },
      },
      // Whatever was chosen, the user has decided about a fixed record of another org that was left out
      ...(current.setup?.droppedConstants
        ? {
            setup: {
              ...current.setup,
              droppedConstants: forgetDroppedConstant(current.setup.droppedConstants, sobject, names.target),
            },
          }
        : {}),
    }));
    setSaving(false);
    if (!saved) {
      setSaveFailed(true);
      return;
    }
    onSaved?.();
    onClose();
  }

  return (
    <Modal
      header={targetField?.label ?? candidate?.label ?? fieldName}
      tagline={`${objectPlan.label} (${sobject}.${fieldName})`}
      size={kind === 'replace' ? 'md' : 'sm'}
      closeDisabled={saving}
      onClose={onClose}
      footer={
        <>
          <button className="slds-button slds-button_neutral" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button className="slds-button slds-button_brand" disabled={saving || !isValid} onClick={save}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div data-testid="migration-field-fix">
        {saveFailed && (
          <ScopedNotification theme="error" className="slds-m-bottom_small">
            {error ?? 'The change was not saved. Try again.'}
          </ScopedNotification>
        )}
        <RadioGroup label="What to do with this field">
          {options.map((option) => (
            <Radio
              key={option.kind}
              id={`${radioName}-${option.kind}`}
              name={radioName}
              value={option.kind}
              label={option.label}
              checked={kind === option.kind}
              disabled={saving || option.disabled}
              onChange={() => setKind(option.kind)}
            />
          ))}
        </RadioGroup>

        {kind === 'exclude' && currentChoice.kind !== 'exclude' && canCopy && (
          <p className="slds-text-color_weak slds-m-top_x-small">
            Until records are written, this also removes the values of the field from this device. To copy it again, the records have to be
            read again.
          </p>
        )}

        {kind === 'replace' && (
          <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_small">
            <thead>
              <tr>
                <th scope="col">Source value</th>
                <th scope="col" className="slds-text-align_right">
                  Records
                </th>
                <th scope="col">Target value</th>
              </tr>
            </thead>
            <tbody>
              {sourceValues.map((value) => (
                <tr key={value}>
                  <th scope="row" className="slds-cell-wrap">
                    {value}
                  </th>
                  <td className="slds-text-align_right">{counts[value]?.toLocaleString() ?? ''}</td>
                  <td>
                    <ComboboxWithItems
                      comboboxProps={{
                        label: `Target value for ${value}`,
                        hideLabel: true,
                        placeholder: rejectedValues.includes(value) ? 'Not in target, select a value' : 'Unchanged',
                        itemLength: 7,
                        disabled: saving,
                        usePortal: true,
                      }}
                      items={[
                        { id: KEEP_VALUE, value: KEEP_VALUE, label: 'Keep value' },
                        ...(isRequired ? [] : [{ id: BLANK_VALUE, value: BLANK_VALUE, label: 'Leave blank' }]),
                        ...picklistItems,
                        // A recipe may hold a value the target does not list
                        ...(valueMap[value] && !picklistItems.some(({ id }) => id === valueMap[value])
                          ? [{ id: valueMap[value], value: valueMap[value], label: valueMap[value] }]
                          : []),
                      ]}
                      selectedItemId={valueMap[value] === undefined ? null : valueMap[value] || BLANK_VALUE}
                      onSelected={(item) => {
                        setValueMap(({ [value]: _removed, ...others }) =>
                          item.id === KEEP_VALUE ? others : { ...others, [value]: item.id === BLANK_VALUE ? '' : item.id },
                        );
                      }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {kind === 'fixed' && (
          <div className="slds-m-top_small" style={{ maxWidth: '24rem' }}>
            {fixedItems ? (
              <ComboboxWithItems
                comboboxProps={{ label: 'Value', placeholder: 'Select a value', itemLength: 7, disabled: saving, usePortal: true }}
                items={fixedItems}
                selectedItemId={fixedValue || null}
                onSelected={(item) => setFixedValue(item?.id ?? '')}
              />
            ) : (
              <>
                <label className="slds-form-element__label" htmlFor={`${radioName}-value`}>
                  Value
                </label>
                <input
                  id={`${radioName}-value`}
                  className="slds-input"
                  disabled={saving}
                  value={fixedValue}
                  placeholder={targetField?.type === 'reference' ? 'Id of a record in the target org' : undefined}
                  onChange={(event) => setFixedValue(event.target.value)}
                />
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};
