import type { MaskRule } from '@jetstream/data-migration-engine';
import { ComboboxWithItems, Grid } from '@jetstream/ui';
import { useState } from 'react';
import { MASK_LABELS } from './migration-ui-utils';

interface MigrationFieldMaskProps {
  id: string;
  /** Label of the field that is masked */
  label: string;
  /** The mask that applies now, also when it comes from masking contact details */
  mask: MaskRule | undefined;
  kinds: MaskRule['kind'][];
  disabled: boolean;
  /** Why the field does not accept this mask, as the end of a sentence that starts with the field. Null when it does. */
  getProblem: (mask: Pick<MaskRule, 'kind' | 'value'>) => string | null;
  onSave: (mask: Pick<MaskRule, 'kind' | 'value'>) => void;
  onClose: () => void;
}

/** Chooses how the values of one field are masked. A fixed value is saved once it is typed. */
export const MigrationFieldMask = ({ id, label, mask, kinds, disabled, getProblem, onSave, onClose }: MigrationFieldMaskProps) => {
  const [kind, setKind] = useState<MaskRule['kind']>(mask?.kind ?? 'none');
  const [value, setValue] = useState(mask?.value ?? '');

  const problem = kind === 'constant' ? getProblem({ kind, value }) : null;

  function save(nextKind: MaskRule['kind']) {
    onSave(nextKind === 'constant' ? { kind: nextKind, value } : { kind: nextKind });
    onClose();
  }

  return (
    <div>
      <ComboboxWithItems
        comboboxProps={{ label: `Masking of ${label}`, hideLabel: true, itemLength: 7, disabled, usePortal: true }}
        items={(['none', ...kinds] as const).map((item) => ({ id: item, value: item, label: MASK_LABELS[item] }))}
        selectedItemId={kind}
        onSelected={(item) => {
          const nextKind = item.id as MaskRule['kind'];
          setKind(nextKind);
          if (nextKind !== 'constant') {
            save(nextKind);
          }
        }}
      />
      {kind === 'constant' && (
        <input
          id={`${id}-value`}
          className="slds-input slds-m-top_xx-small"
          aria-label={`Fixed value for ${label}`}
          placeholder="Value for all records"
          disabled={disabled}
          value={value}
          aria-invalid={!!problem && !!value}
          onChange={(event) => setValue(event.target.value)}
        />
      )}
      {problem && value && (
        <p className="slds-text-color_error" role="alert">
          {label} {problem}.
        </p>
      )}
      <Grid className="slds-m-top_xx-small">
        {kind === 'constant' && (
          <button className="slds-button" disabled={disabled || !!problem} onClick={() => save('constant')}>
            Save
          </button>
        )}
        <button className="slds-button" onClick={onClose}>
          Cancel
        </button>
      </Grid>
    </div>
  );
};
