import type { FieldStats, MaskRule, ObjectPlan, ObjectSettings } from '@jetstream/data-migration-engine';
import { CONTACT_MASKS, getMaskKinds, getMaskProblem } from '@jetstream/data-migration-engine';
import type { DescribeSObjectResult } from '@jetstream/types';
import { SearchInput, Tabs } from '@jetstream/ui';
import { useState } from 'react';
import { getFieldChoice, setFieldMask, setFieldsExcluded } from './migration-field-choice';
import { MASK_LABELS } from './migration-ui-utils';
import { MigrationFieldMask } from './MigrationFieldMask';

/**
 * The field list of an object takes what is left of the window below the page header, the object's settings and
 * the field search, so it can be worked through without scrolling the page. Never less than 24rem.
 */
const FIELD_TABLE_MAX_HEIGHT = 'max(24rem, calc(100vh - 38rem))';

interface FieldRow {
  field: string;
  label: string;
  copied: boolean;
  reason: string;
  /** The user can exclude this copied field */
  canExclude: boolean;
  /** The user excluded this field and can include it again */
  canRestore: boolean;
  /** The values are copied, replaced or set to a fixed one, which can be changed */
  canEditValues: boolean;
  /** Undefined when the values were not read from the source */
  withValue?: number;
  /** Undefined when the values are stored nowhere */
  mask?: {
    rule: MaskRule | undefined;
    kinds: MaskRule['kind'][];
    getProblem: (mask: Pick<MaskRule, 'kind' | 'value'>) => string | null;
  };
}

interface MigrationFieldListProps {
  objectPlan: ObjectPlan;
  sourceDescribe: DescribeSObjectResult | undefined;
  targetDescribe: DescribeSObjectResult | undefined;
  maskContactDetails: boolean;
  /** Counts of what was read. Left out before the records are read. */
  fieldStats?: Record<string, FieldStats>;
  readFields?: string[];
  tableMaxHeight?: string;
  maskDisabledReason?: string;
  disabled: boolean;
  /** `removesValues` says that values which may be stored already are left out or masked with it */
  onChange: (settings: Partial<ObjectSettings>, removesValues: boolean) => void;
  /** Without it, values can only be masked */
  onEditValues?: (field: string) => void;
}

/** The fields of one object: which are copied, which are not and why */
export const MigrationFieldList = ({
  objectPlan,
  sourceDescribe,
  targetDescribe,
  maskContactDetails,
  fieldStats,
  readFields,
  tableMaxHeight = FIELD_TABLE_MAX_HEIGHT,
  maskDisabledReason,
  disabled,
  onChange,
  onEditValues,
}: MigrationFieldListProps) => {
  // Shared by the three tabs, so a search is kept when switching between them
  const [fieldSearch, setFieldSearch] = useState('');
  const [fieldToMask, setFieldToMask] = useState<string | null>(null);
  const { sobject, settings } = objectPlan;

  const getWithValue = (fieldName: string) => fieldStats?.[fieldName]?.nonNull ?? (readFields?.includes(fieldName) ? 0 : undefined);
  const candidates = new Map(objectPlan.candidateFields.map((candidate) => [candidate.source, candidate]));
  const sourceFields = new Map(sourceDescribe?.fields.map((field) => [field.name, field]));
  const targetFields = new Map(targetDescribe?.fields.map((field) => [field.name, field]));
  const getMask = (source: string, target?: string): FieldRow['mask'] => {
    const field = sourceFields.get(source);
    const targetField = target ? targetFields.get(target) : null;
    const kinds = field ? getMaskKinds(field, targetField) : [];
    const rule = objectPlan.masks.find((mask) => mask.field === source);
    return kinds.length || rule
      ? { rule, kinds, getProblem: (nextMask) => getMaskProblem({ field: source, ...nextMask }, field, targetField) }
      : undefined;
  };
  const getChoice = (source: string) => getFieldChoice(settings, { source, target: candidates.get(source)?.target ?? source });

  const copiedRows: FieldRow[] = objectPlan.fields.map(({ source, target, label, required }) => ({
    field: source,
    label,
    copied: true,
    reason: [required && 'Required in the target org', getChoice(source).kind === 'replace' && 'Values are replaced']
      .filter(Boolean)
      .join('. '),
    canExclude: !required,
    canRestore: false,
    canEditValues: true,
    withValue: getWithValue(source),
    mask: getMask(source, target),
  }));
  const notCopiedRows: FieldRow[] = objectPlan.dropped
    .map(({ field, label, reason, stillRead }) => {
      const choice = getChoice(field).kind;
      return {
        field,
        label,
        copied: false,
        reason: stillRead ? `${reason}. Still read, because it is ${stillRead}` : reason,
        canExclude: false,
        canRestore: choice === 'exclude' && (settings.fields.mode === 'allExcept' || candidates.has(field)),
        canEditValues: choice === 'fixed',
        withValue: getWithValue(field),
        mask: stillRead ? getMask(field) : undefined,
      };
    })
    // What the user excluded comes first, since those are the rows they can change
    .sort((rowA, rowB) => Number(rowB.canRestore) - Number(rowA.canRestore));
  const allRows = [...copiedRows, ...notCopiedRows].sort((rowA, rowB) => rowA.label.localeCompare(rowB.label));

  const setExcluded = (fieldNames: string[], excluded: boolean) =>
    onChange({ fields: setFieldsExcluded(settings.fields, fieldNames, excluded) }, excluded);

  function saveMask(field: string, mask: Pick<MaskRule, 'kind' | 'value'>) {
    const type = sourceFields.get(field)?.type;
    const isMaskedByDefault = maskContactDetails && !!type && !!CONTACT_MASKS[type];
    const isMaskedNow = objectPlan.masks.some((rule) => rule.field === field);
    onChange({ masks: setFieldMask(settings.masks, field, mask, isMaskedByDefault) }, mask.kind !== 'none' && !isMaskedNow);
  }

  function fieldTable(allFields: FieldRow[]) {
    const searchText = fieldSearch.trim().toLowerCase();
    const rows = allFields.filter(({ field, label }) => `${label} ${field}`.toLowerCase().includes(searchText));
    if (!rows.length) {
      return <p className="slds-text-color_weak">{searchText ? 'No fields match your search.' : 'No fields.'}</p>;
    }
    const excludable = rows.filter(({ canExclude }) => canExclude).map(({ field }) => field);
    const restorable = rows.filter(({ canRestore }) => canRestore).map(({ field }) => field);
    return (
      <>
        <div className="slds-m-bottom_xx-small">
          {excludable.length > 0 && (
            <button className="slds-button" disabled={disabled} onClick={() => setExcluded(excludable, true)}>
              Exclude all {excludable.length} {searchText ? 'found' : 'listed'}
            </button>
          )}
          {restorable.length > 0 && (
            <button className="slds-button" disabled={disabled} onClick={() => setExcluded(restorable, false)}>
              Include all {restorable.length} {searchText ? 'found' : 'listed'}
            </button>
          )}
        </div>
        <div style={{ maxHeight: tableMaxHeight, overflowY: 'auto' }}>
          {/* Fixed column widths, so the columns stay put when a tab with longer or shorter reasons is shown */}
          <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-no-row-hover slds-table_fixed-layout">
            <thead>
              <tr>
                <th scope="col" style={{ width: '32%' }}>
                  Field
                </th>
                <th scope="col" style={{ width: '5rem' }}>
                  Included
                </th>
                {fieldStats && (
                  <th scope="col" className="slds-text-align_right" style={{ width: '11rem' }}>
                    Records with a value
                  </th>
                )}
                <th scope="col" style={{ width: '14rem' }}>
                  Masking
                </th>
                <th scope="col">Reason</th>
                <th scope="col" style={{ width: '12rem' }}>
                  <span className="slds-assistive-text">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ field, label, copied, reason, canExclude, canRestore, canEditValues, withValue, mask }) => (
                <tr key={field}>
                  <th scope="row" className="slds-cell-wrap">
                    {label} <span className="slds-text-color_weak">({field})</span>
                  </th>
                  <td>{copied ? 'Yes' : 'No'}</td>
                  {fieldStats && (
                    <td className="slds-text-align_right">{withValue === undefined ? 'Unknown' : withValue.toLocaleString()}</td>
                  )}
                  <td className="slds-cell-wrap">
                    {mask && fieldToMask === field && (
                      <MigrationFieldMask
                        id={`migration-mask-${sobject}-${field}`}
                        label={label}
                        mask={mask.rule}
                        kinds={mask.kinds}
                        getProblem={mask.getProblem}
                        disabled={disabled}
                        onSave={(nextMask) => saveMask(field, nextMask)}
                        onClose={() => setFieldToMask(null)}
                      />
                    )}
                    {mask && fieldToMask !== field && (
                      <button
                        className="slds-button"
                        disabled={disabled || !!maskDisabledReason}
                        title={maskDisabledReason}
                        aria-label={`Masking of ${label}: ${MASK_LABELS[mask.rule?.kind ?? 'none']}`}
                        onClick={() => setFieldToMask(field)}
                      >
                        {MASK_LABELS[mask.rule?.kind ?? 'none']}
                      </button>
                    )}
                  </td>
                  <td className="slds-cell-wrap">{reason}</td>
                  <td className="slds-text-align_right">
                    {canEditValues && onEditValues && (
                      <button
                        className="slds-button"
                        disabled={disabled}
                        aria-label={`Edit values of ${label}`}
                        onClick={() => onEditValues(field)}
                      >
                        Edit values
                      </button>
                    )}
                    {canExclude && (
                      <button
                        className="slds-button"
                        disabled={disabled}
                        aria-label={`Exclude ${label}`}
                        onClick={() => setExcluded([field], true)}
                      >
                        Exclude
                      </button>
                    )}
                    {canRestore && (
                      <button
                        className="slds-button"
                        disabled={disabled}
                        aria-label={`Include ${label}`}
                        onClick={() => setExcluded([field], false)}
                      >
                        Include
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  return (
    <div className="slds-m-top_x-small">
      <div style={{ maxWidth: '32rem' }}>
        <SearchInput
          id={`migration-field-search-${sobject}`}
          ariaLabel={`Search the fields of ${objectPlan.label}`}
          placeholder="Search fields"
          value={fieldSearch}
          onChange={setFieldSearch}
        />
      </div>
      <Tabs
        initialActiveId="copied"
        tabs={[
          { id: 'copied', title: `Included (${copiedRows.length})`, content: fieldTable(copiedRows) },
          { id: 'notCopied', title: `Excluded (${notCopiedRows.length})`, content: fieldTable(notCopiedRows) },
          { id: 'all', title: `All fields (${allRows.length})`, content: fieldTable(allRows) },
        ]}
      />
    </div>
  );
};
