import type { LoadPreview, PreviewAction, PreviewSample } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { Modal } from '@jetstream/ui';
import { useMemo } from 'react';
import { MigrationGrid, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';

interface MigrationPreviewModalProps {
  objectLabel: string;
  actionLabel: string;
  action: PreviewAction;
  preview: LoadPreview;
  sourceOrg: SalesforceOrgUi | null;
  targetOrg: SalesforceOrgUi;
  onClose: () => void;
}

const RECORD_COLUMNS: MigrationGridColumn[] = [
  { key: 'name', label: 'Record', width: 220, recordIn: 'source', recordIdKey: 'sourceId' },
  { key: 'targetId', label: 'Target record', width: 180, recordIn: 'target' },
  { key: 'matchedBy', label: 'Matched on', width: 160 },
];
const CHANGE_COLUMNS: MigrationGridColumn[] = [
  ...RECORD_COLUMNS,
  { key: 'field', label: 'Field', width: 180 },
  { key: 'from', label: 'Current value', width: 240 },
  { key: 'to', label: 'New value', width: 240 },
  { key: 'notes', label: 'Notes', width: 360 },
];
const REASON_COLUMNS: MigrationGridColumn[] = [
  ...RECORD_COLUMNS,
  { key: 'reason', label: 'Reason', width: 480 },
  { key: 'notes', label: 'Notes', width: 360 },
];

/** One row per changed field, so old and new values can be compared, sorted and filtered */
function toRows(samples: PreviewSample[]): MigrationGridRow[] {
  return samples.flatMap(({ sourceId, name, targetId, matchedBy, reason, notes, changes }) => {
    const base = { sourceId, name, targetId: targetId ?? '', matchedBy: matchedBy ?? '', reason: reason ?? '', notes: notes.join('; ') };
    if (!changes.length) {
      return [{ ...base, _key: sourceId, field: '', from: '', to: '' }];
    }
    return changes.map(({ field, from, to }) => ({ ...base, _key: `${sourceId}-${field}`, field, from: from ?? '', to: to ?? '' }));
  });
}

/** Keeps a field from replacing one of the row's own values */
const toFieldKey = (field: string) => `field_${field}`;

/** One row per new record with a column per field, like any list of records */
export function toCreateGrid(samples: PreviewSample[]): { columns: MigrationGridColumn[]; rows: MigrationGridRow[] } {
  const fields = Array.from(new Set(samples.flatMap(({ changes }) => changes.map(({ field }) => field))));
  const hasNotes = samples.some(({ notes }) => notes.length > 0);
  return {
    columns: [
      RECORD_COLUMNS[0],
      ...(hasNotes ? [{ key: 'notes', label: 'Notes', width: 300 }] : []),
      ...fields.map((field) => ({ key: toFieldKey(field), label: field, width: 180 })),
    ],
    rows: samples.map(({ sourceId, name, notes, changes }) => ({
      ...Object.fromEntries(fields.map((field) => [toFieldKey(field), ''])),
      ...Object.fromEntries(changes.map(({ field, to }) => [toFieldKey(field), to ?? ''])),
      _key: sourceId,
      sourceId,
      name,
      notes: notes.join('; '),
    })),
  };
}

/** The records behind one number of the review, with the values that change */
export const MigrationPreviewModal = ({
  objectLabel,
  actionLabel,
  action,
  preview,
  sourceOrg,
  targetOrg,
  onClose,
}: MigrationPreviewModalProps) => {
  const samples = preview.samples[action];
  const { columns, rows } = useMemo(
    () =>
      action === 'insert'
        ? toCreateGrid(samples)
        : { columns: action === 'update' ? CHANGE_COLUMNS : REASON_COLUMNS, rows: toRows(samples) },
    [action, samples],
  );
  const total = preview[action];
  return (
    <Modal
      testId="migration-preview-modal"
      header={`${objectLabel}: ${actionLabel}`}
      tagline={
        samples.length < total
          ? `The first ${samples.length.toLocaleString()} of ${total.toLocaleString()} records`
          : `${total.toLocaleString()} records`
      }
      size="lg"
      onClose={onClose}
      footer={
        <button className="slds-button slds-button_neutral" onClick={onClose}>
          Close
        </button>
      }
    >
      <MigrationGrid columns={columns} rows={rows} height="60vh" sourceOrg={sourceOrg} targetOrg={targetOrg} />
    </Modal>
  );
};
