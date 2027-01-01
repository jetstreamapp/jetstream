import type { CandidateComparison, ComparedField, ComparedValue, HiddenValueReason } from '@jetstream/data-migration-engine';
import { COMPARED_FIELDS_SHOWN_AT_FIRST } from '@jetstream/data-migration-engine';
import { Icon, Radio, RadioGroup, ScopedNotification, Spinner } from '@jetstream/ui';
import { useState, type CSSProperties } from 'react';

/** The engine keeps no more than this many */
const MAX_CANDIDATES = 20;
const MAX_VALUE_LENGTH = 120;
const FIELD_COLUMN_WIDTH = '11rem';
const RECORD_COLUMN_WIDTH = '15rem';

const HIDDEN_LABELS: Record<HiddenValueReason, string> = {
  masked: 'Masked',
  excluded: 'Excluded',
  notRead: 'Not read',
};

/** The field names and the source record stay in view while the candidates scroll sideways */
const FIELD_CELL_STYLE: CSSProperties = { position: 'sticky', left: 0, zIndex: 1, width: FIELD_COLUMN_WIDTH, minWidth: FIELD_COLUMN_WIDTH };
/** Leaves room in the dialog for its header and footer, and for the Id field and the notices around the table */
const TABLE_MAX_HEIGHT = 'max(12rem, calc(100vh - 35rem))';
const SOURCE_CELL_STYLE: CSSProperties = {
  position: 'sticky',
  left: FIELD_COLUMN_WIDTH,
  zIndex: 1,
  width: RECORD_COLUMN_WIDTH,
  minWidth: RECORD_COLUMN_WIDTH,
};
const CANDIDATE_CELL_STYLE: CSSProperties = { width: RECORD_COLUMN_WIDTH, minWidth: RECORD_COLUMN_WIDTH };
/** The records and their radio buttons stay in view while the fields scroll */
const getHeaderStyle = (style: CSSProperties): CSSProperties => ({ ...style, position: 'sticky', top: 0, zIndex: style.zIndex ? 3 : 2 });

function formatValue({ value, label }: ComparedValue, type: string): string {
  if (value === null) {
    return '';
  }
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  if (type === 'datetime') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }
  return label ? `${label} (${value})` : String(value);
}

const ValueText = ({ text, fieldLabel }: { text: string; fieldLabel: string }) => {
  const [showAll, setShowAll] = useState(false);
  if (!text) {
    return <span className="slds-text-color_weak">Blank</span>;
  }
  if (text.length <= MAX_VALUE_LENGTH) {
    return <span style={{ overflowWrap: 'anywhere' }}>{text}</span>;
  }
  return (
    <span style={{ overflowWrap: 'anywhere', whiteSpace: showAll ? 'pre-wrap' : undefined }}>
      {showAll ? text : `${text.slice(0, MAX_VALUE_LENGTH)}…`}{' '}
      <button
        className="slds-button"
        aria-expanded={showAll}
        aria-label={`Show ${showAll ? 'less' : 'more'} of ${fieldLabel}`}
        onClick={() => setShowAll(!showAll)}
      >
        {showAll ? 'Show less' : 'Show more'}
      </button>
    </span>
  );
};

interface FieldRowProps {
  field: ComparedField;
  candidateIds: string[];
}

const FieldRow = ({ field, candidateIds }: FieldRowProps) => {
  const { label, name, type, isMatchKey, source, written, hiddenReason, candidates } = field;
  return (
    <tr>
      <th scope="row" className="slds-cell-wrap slds-theme_default" style={FIELD_CELL_STYLE} title={name}>
        {label}
        {isMatchKey && <div className="slds-text-color_weak slds-text-body_small">Matched on</div>}
      </th>
      <td className="slds-cell-wrap slds-theme_default" style={SOURCE_CELL_STYLE}>
        {hiddenReason ? (
          <em className="slds-text-color_weak">{HIDDEN_LABELS[hiddenReason]}</em>
        ) : (
          <ValueText text={formatValue(source, type)} fieldLabel={label} />
        )}
        {written && (
          <div className="slds-text-color_weak">
            {written.value === null ? 'Written as blank' : `Written as ${formatValue(written, type)}`}
          </div>
        )}
      </td>
      {candidateIds.map((candidateId) => {
        const candidate = candidates[candidateId];
        return (
          <td key={candidateId} className="slds-cell-wrap" style={CANDIDATE_CELL_STYLE}>
            {candidate?.isSameAsSource && (
              <Icon
                type="utility"
                icon="check"
                description={written ? 'Same as what will be written' : 'Same as source'}
                className="slds-icon slds-icon_xx-small slds-icon-text-success slds-m-right_xx-small"
                omitContainer
              />
            )}{' '}
            {candidate && <ValueText text={formatValue(candidate, type)} fieldLabel={label} />}
          </td>
        );
      })}
    </tr>
  );
};

interface MigrationCandidateTableProps {
  sourceName: string;
  sourceId: string;
  candidateIds: string[];
  /** Candidate Id -> where it comes from, for the ones that have to be told apart by that */
  origins: Record<string, string>;
  /** Null while it is read, and when that failed */
  comparison: CandidateComparison | null;
  error: string | null;
  chosenId: string | null;
  showAllFields: boolean;
  onShowAllFields: (showAllFields: boolean) => void;
  onChoose: (candidateId: string) => void;
  onCompareAgain: () => void;
}

/** The source record next to the records it could be matched to, one of which is chosen at the top of its column */
export const MigrationCandidateTable = ({
  sourceName,
  sourceId,
  candidateIds,
  origins,
  comparison,
  error,
  chosenId,
  showAllFields,
  onShowAllFields,
  onChoose,
  onCompareAgain,
}: MigrationCandidateTableProps) => {
  const { fields = [], missingIds = [], names = {} } = comparison ?? {};
  const shownFields = showAllFields ? fields : fields.slice(0, COMPARED_FIELDS_SHOWN_AT_FIRST);
  const hasHiddenValues = shownFields.some(({ hiddenReason }) => hiddenReason === 'masked' || hiddenReason === 'excluded');

  return (
    <RadioGroup label="Possible matches" hasNonRadioControls>
      {error && (
        <ScopedNotification theme="warning" className="slds-m-bottom_x-small">
          The records could not be compared, so only their Ids are shown. {error}{' '}
          <button className="slds-button" onClick={onCompareAgain}>
            Try again
          </button>
        </ScopedNotification>
      )}
      <div className="slds-is-relative" style={{ overflow: 'auto', maxHeight: TABLE_MAX_HEIGHT }}>
        <table
          className="slds-table slds-table_bordered slds-table_cell-buffer slds-no-row-hover"
          style={{ width: 'auto' }}
          aria-busy={!comparison && !error}
        >
          <caption className="slds-assistive-text">The source record and its possible matches in the target org</caption>
          <thead>
            <tr>
              <th scope="col" style={getHeaderStyle(FIELD_CELL_STYLE)}>
                Field
              </th>
              <th scope="col" className="slds-cell-wrap" style={getHeaderStyle(SOURCE_CELL_STYLE)}>
                Source record
                <div style={{ overflowWrap: 'anywhere' }}>{sourceName}</div>
                {sourceName !== sourceId && <div className="slds-text-color_weak slds-text-body_small">{sourceId}</div>}
              </th>
              {candidateIds.map((candidateId) => {
                const isMissing = missingIds.includes(candidateId);
                return (
                  <th key={candidateId} scope="col" className="slds-cell-wrap" style={getHeaderStyle(CANDIDATE_CELL_STYLE)}>
                    <Radio
                      id={`migration-match-${candidateId}`}
                      name="migration-match"
                      value={candidateId}
                      checked={chosenId === candidateId}
                      disabled={isMissing}
                      label={
                        names[candidateId] ? (
                          <>
                            {names[candidateId]} <span className="slds-text-color_weak">{candidateId}</span>
                          </>
                        ) : (
                          candidateId
                        )
                      }
                      onChange={onChoose}
                    />
                    {/* Not part of the label, which names the record */}
                    {origins[candidateId] && <div>{origins[candidateId]}</div>}
                    {isMissing && <div className="slds-text-color_error">Deleted, or you do not have access to it</div>}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shownFields.map((field) => (
              <FieldRow key={field.name} field={field} candidateIds={candidateIds} />
            ))}
          </tbody>
        </table>
        {!comparison && !error && (
          <div className="slds-is-relative" style={{ height: '6rem' }}>
            <Spinner />
          </div>
        )}
      </div>
      {fields.length > COMPARED_FIELDS_SHOWN_AT_FIRST && (
        <button className="slds-button slds-m-top_x-small" onClick={() => onShowAllFields(!showAllFields)}>
          {showAllFields ? 'Show fewer fields' : `Show all ${fields.length.toLocaleString()} fields`}
        </button>
      )}
      {comparison && (
        <p className="slds-text-color_weak slds-m-top_xx-small">
          A check mark shows a value that is the same as in the source record
          {fields.some(({ written }) => written) && ', or as what will be written instead'}.
          {hasHiddenValues && ' Masked and excluded values of the source record are not shown or compared.'}
          {candidateIds.length >= MAX_CANDIDATES && ` No more than ${MAX_CANDIDATES} possible matches are listed.`}
        </p>
      )}
    </RadioGroup>
  );
};
