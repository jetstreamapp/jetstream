import { getErrorMessage } from '@jetstream/shared/utils';
import type { ListItem, SalesforceOrgUi, UiTabSection } from '@jetstream/types';
import { ComboboxWithItems, Icon, ScopedNotification, Spinner, Tabs } from '@jetstream/ui';
import { useEffect, useMemo, useState } from 'react';
import { ACTION_LABELS, buildMigrationPlan, type MigrationPlan } from './data-migration-datasets';
import { fetchMatches } from './data-migration-fetch';
import type {
  MigrationData,
  MigrationMatches,
  MigrationRecordPlan,
  MigrationRecordResolution,
  MigrationReferencePlan,
  MigrationSettings,
} from './data-migration-types';
import { getOrgLabel } from './data-migration-utils';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { MigrationGrid, type MigrationGridColumn, type MigrationGridRow, toGridValue } from './MigrationGrid';

/** Long lists of decisions are capped so the page stays usable. The rest keep their automatic outcome. */
const MAX_DECISIONS_SHOWN = 50;
/** Combobox item for "no decision made", since an item needs an id */
const NO_RESOLUTION_ID = '__none__';
const SALESFORCE_ID_RGX = /^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/;

interface DataMigrationReviewProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  apiVersion: string;
  data: MigrationData;
  settings: MigrationSettings;
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  onSettingsChange: (settings: MigrationSettings) => void;
  onBack: () => void;
  onRun: (plan: MigrationPlan) => void;
}

/**
 * The dry run. It looks in the target for existing records, then shows exactly what will be created and updated.
 * Nothing is written here, and every decision the user makes rebuilds the plan on the spot.
 */
export const DataMigrationReview = ({
  sourceOrg,
  targetOrg,
  apiVersion,
  data,
  settings,
  headerActions,
  canWrite,
  writeDeniedReason,
  onSettingsChange,
  onBack,
  onRun,
}: DataMigrationReviewProps) => {
  const [matches, setMatches] = useState<MigrationMatches | null>(null);
  const [progress, setProgress] = useState('Starting');
  const [error, setError] = useState<string | null>(null);
  // Matching only depends on which fields are compared, not on the decisions made on this page
  const { objects: objectSettings, referenceMatchFields } = settings;

  useEffect(() => {
    let cancelled = false;
    setMatches(null);
    setError(null);
    fetchMatches({ sourceOrg, targetOrg }, data, { objects: objectSettings, referenceMatchFields, resolutions: {} }, (message) => {
      if (!cancelled) {
        setProgress(message);
      }
    })
      .then((result) => !cancelled && setMatches(result))
      .catch((ex) => !cancelled && setError(getErrorMessage(ex)));
    return () => {
      cancelled = true;
    };
  }, [sourceOrg, targetOrg, data, objectSettings, referenceMatchFields]);

  const plan = useMemo(
    () => (matches ? buildMigrationPlan(data, settings, matches, apiVersion) : null),
    [data, settings, matches, apiVersion],
  );

  function setResolution(sourceId: string, resolution: MigrationRecordResolution | null) {
    const { [sourceId]: _removed, ...resolutions } = settings.resolutions;
    onSettingsChange({ ...settings, resolutions: resolution ? { ...resolutions, [sourceId]: resolution } : resolutions });
  }

  const blockedReason = !canWrite
    ? writeDeniedReason
    : plan?.errors.length
      ? 'Fix the errors before migrating'
      : plan && plan.writeCount === 0
        ? 'There is nothing to create or update'
        : undefined;

  const ambiguousRecords = plan?.recordPlans.filter(({ needsDecision }) => needsDecision) ?? [];
  const unmatchedReferences = plan?.referencePlans.filter(({ sourceId, targetId }) => !targetId || settings.resolutions[sourceId]) ?? [];

  const previewTabs = useMemo((): UiTabSection[] => {
    if (!plan) {
      return [];
    }
    return plan.summaries.map(({ sobject, recordCount }) => ({
      id: sobject,
      title: `${sobject} (${recordCount.toLocaleString()})`,
      content: <RecordPreview recordPlans={plan.recordPlans.filter((recordPlan) => recordPlan.sobject === sobject)} />,
    }));
  }, [plan]);

  return (
    <div className="slds-p-around_small">
      {!plan && !error && (
        <div className="slds-is-relative slds-p-around_large">
          <Spinner />
          <p className="slds-text-align_center slds-m-top_large">{progress}…</p>
        </div>
      )}
      {error && <ScopedNotification theme="error">{error}</ScopedNotification>}

      {plan && (
        <>
          {!targetOrg.orgIsSandbox && (
            <ScopedNotification theme="warning" className="slds-m-bottom_small">
              The target is a <strong>production</strong> org. Review every record and warning carefully before continuing.
            </ScopedNotification>
          )}
          <p className="slds-m-bottom_small">
            Migrating from <strong>{getOrgLabel(sourceOrg)}</strong> into <strong>{getOrgLabel(targetOrg)}</strong>. This is a preview -
            nothing has been written yet.
          </p>

          {plan.errors.map((message) => (
            <ScopedNotification key={message} theme="error" className="slds-m-bottom_x-small">
              {message}
            </ScopedNotification>
          ))}

          <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-bottom_medium">
            <thead>
              <tr className="slds-line-height_reset">
                <th scope="col">Object</th>
                <th scope="col">Create</th>
                <th scope="col">Update existing</th>
                <th scope="col">Use existing</th>
                <th scope="col">Needs a decision</th>
                <th scope="col">Skipped</th>
                <th scope="col">Fields copied</th>
              </tr>
            </thead>
            <tbody>
              {plan.summaries.map(({ sobject, actionCounts, copiedFieldCount }) => (
                <tr key={sobject}>
                  <th scope="row">{sobject}</th>
                  <td>{actionCounts.create.toLocaleString()}</td>
                  <td>{actionCounts.update.toLocaleString()}</td>
                  <td>{actionCounts.useExisting.toLocaleString()}</td>
                  <td className={actionCounts.unresolved ? 'slds-text-color_error' : undefined}>
                    {actionCounts.unresolved.toLocaleString()}
                  </td>
                  <td>{actionCounts.skip.toLocaleString()}</td>
                  <td>{copiedFieldCount}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {ambiguousRecords.length > 0 && (
            <AmbiguousRecords recordPlans={ambiguousRecords} resolutions={settings.resolutions} onResolve={setResolution} />
          )}

          {unmatchedReferences.length > 0 && (
            <UnmatchedReferences referencePlans={unmatchedReferences} resolutions={settings.resolutions} onResolve={setResolution} />
          )}

          {plan.warnings.length > 0 && (
            <>
              <h3 className="slds-text-heading_small slds-m-bottom_x-small">Things to know</h3>
              <ul className="slds-list_dotted slds-m-bottom_medium">
                {plan.warnings.map(({ code, sobject, fieldName, count, message }) => (
                  <li key={`${code}-${sobject}-${fieldName}`}>
                    <strong>
                      {sobject}
                      {fieldName ? `.${fieldName}` : ''}
                    </strong>{' '}
                    ({count.toLocaleString()} records): {message}
                  </li>
                ))}
              </ul>
            </>
          )}

          <h3 className="slds-text-heading_small slds-m-bottom_x-small">Records</h3>
          <p className="slds-text-color_weak slds-m-bottom_x-small">
            Every record, what will happen to it, and the values that will be written.
          </p>
          <Tabs tabs={previewTabs} initialActiveId={previewTabs[0]?.id} />
        </>
      )}

      <HeaderActionsPortal container={headerActions}>
        <button className="slds-button slds-button_neutral" onClick={onBack}>
          <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
          Go Back
        </button>
        <button
          className="slds-button slds-button_brand"
          disabled={!plan || !!blockedReason}
          title={blockedReason}
          onClick={() => plan && onRun(plan)}
        >
          Continue to migration
        </button>
      </HeaderActionsPortal>
    </div>
  );
};

const RecordPreview = ({ recordPlans }: { recordPlans: MigrationRecordPlan[] }) => {
  const [filter, setFilter] = useState('');
  const columns = useMemo((): MigrationGridColumn[] => {
    const valueHeaders = new Set(recordPlans.flatMap(({ values }) => Object.keys(values)));
    valueHeaders.delete('Id');
    return [
      { key: '_action', label: 'Action', width: 150 },
      { key: '_name', label: 'Record', width: 220 },
      { key: '_sourceId', label: 'Source Id', width: 180 },
      { key: '_targetId', label: 'Target Id', width: 180 },
      ...Array.from(valueHeaders).map((header) => ({ key: header, label: header })),
    ];
  }, [recordPlans]);
  const rows = useMemo(
    (): MigrationGridRow[] =>
      recordPlans.map(({ sourceId, name, action, targetId, values }) => ({
        ...Object.fromEntries(Object.entries(values).map(([header, value]) => [header, toGridValue(value)])),
        _key: sourceId,
        _action: ACTION_LABELS[action],
        _name: name,
        _sourceId: sourceId,
        _targetId: targetId ?? (action === 'create' ? '(new)' : ''),
      })),
    [recordPlans],
  );

  return (
    <div className="slds-p-top_x-small">
      <input
        className="slds-input slds-m-bottom_x-small"
        style={{ width: '16rem' }}
        aria-label="Search the records in this preview"
        placeholder="Search these records"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      <MigrationGrid columns={columns} rows={rows} quickFilterText={filter} height="26rem" />
    </div>
  );
};

interface ResolutionProps {
  resolutions: MigrationSettings['resolutions'];
  onResolve: (sourceId: string, resolution: MigrationRecordResolution | null) => void;
}

function getResolutionValue(resolution: MigrationRecordResolution | undefined) {
  if (!resolution) {
    return '';
  }
  return resolution.type === 'target' ? resolution.targetId : resolution.type;
}

function toResolution(value: string): MigrationRecordResolution | null {
  if (!value || value === NO_RESOLUTION_ID) {
    return null;
  }
  return value === 'create' || value === 'skip' ? { type: value } : { type: 'target', targetId: value };
}

interface ResolutionComboboxProps {
  label: string;
  noResolutionLabel: string;
  items: ListItem[];
  resolution: MigrationRecordResolution | undefined;
  onResolve: (resolution: MigrationRecordResolution | null) => void;
}

const ResolutionCombobox = ({ label, noResolutionLabel, items, resolution, onResolve }: ResolutionComboboxProps) => {
  const allItems = useMemo(
    (): ListItem[] => [{ id: NO_RESOLUTION_ID, label: noResolutionLabel, value: NO_RESOLUTION_ID }, ...items],
    [noResolutionLabel, items],
  );
  const value = getResolutionValue(resolution);
  // A decision that no longer fits the candidates is ignored by the plan, so it is shown as not made
  const selectedItemId = allItems.some(({ id }) => id === value) ? value : NO_RESOLUTION_ID;
  return (
    <ComboboxWithItems
      comboboxProps={{ label, hideLabel: true }}
      items={allItems}
      selectedItemId={selectedItemId}
      onSelected={({ id }) => onResolve(toResolution(id))}
    />
  );
};

function CappedNote({ total }: { total: number }) {
  if (total <= MAX_DECISIONS_SHOWN) {
    return null;
  }
  return (
    <p className="slds-text-color_weak slds-m-top_xx-small">
      Showing the first {MAX_DECISIONS_SHOWN} of {total.toLocaleString()}. Go back and choose a more specific match field to reduce these.
    </p>
  );
}

/** Migrated records whose match is not one-to-one (several targets, or a target shared with another record), so the user has to decide */
const AmbiguousRecords = ({ recordPlans, resolutions, onResolve }: ResolutionProps & { recordPlans: MigrationRecordPlan[] }) => {
  return (
    <div className="slds-m-bottom_medium">
      <h3 className="slds-text-heading_small">Matches that need a decision ({recordPlans.length.toLocaleString()})</h3>
      <p className="slds-text-color_weak slds-m-bottom_x-small">
        Either several target records have the same value as one of these records, or several of these records match the same target record.
        They are left out of the migration until you decide what to do. Only one record can update a target record.
      </p>
      <table className="slds-table slds-table_bordered slds-table_cell-buffer">
        <thead>
          <tr className="slds-line-height_reset">
            <th scope="col">Object</th>
            <th scope="col">Record</th>
            <th scope="col">Source Id</th>
            <th scope="col">What to do</th>
          </tr>
        </thead>
        <tbody>
          {recordPlans.slice(0, MAX_DECISIONS_SHOWN).map(({ sobject, sourceId, name, candidateTargetIds }) => (
            <tr key={sourceId}>
              <td>{sobject}</td>
              <th scope="row">{name}</th>
              <td>{sourceId}</td>
              <td>
                <ResolutionCombobox
                  label={`What to do with ${name}`}
                  noResolutionLabel="Leave out (needs a decision)"
                  items={[
                    ...candidateTargetIds.map((targetId) => ({ id: targetId, label: `Use target record ${targetId}`, value: targetId })),
                    { id: 'create', label: 'Create a new record', value: 'create' },
                    { id: 'skip', label: 'Skip this record', value: 'skip' },
                  ]}
                  resolution={resolutions[sourceId]}
                  onResolve={(resolution) => onResolve(sourceId, resolution)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <CappedNote total={recordPlans.length} />
    </div>
  );
};

/** Looked-up records that could not be matched to exactly one target record */
const UnmatchedReferences = ({
  referencePlans,
  resolutions,
  onResolve,
}: ResolutionProps & { referencePlans: MigrationReferencePlan[] }) => {
  return (
    <div className="slds-m-bottom_medium">
      <h3 className="slds-text-heading_small">Related records not found in the target ({referencePlans.length.toLocaleString()})</h3>
      <p className="slds-text-color_weak slds-m-bottom_x-small">
        The migrated records look up to these, but no single matching record was found. The lookups are left empty unless you provide the Id
        of the target record to use.
      </p>
      <table className="slds-table slds-table_bordered slds-table_cell-buffer">
        <thead>
          <tr className="slds-line-height_reset">
            <th scope="col">Object</th>
            <th scope="col">Record</th>
            <th scope="col">Source Id</th>
            <th scope="col">Target record to use</th>
          </tr>
        </thead>
        <tbody>
          {referencePlans.slice(0, MAX_DECISIONS_SHOWN).map(({ sobject, sourceId, name, candidateTargetIds }) => (
            <tr key={sourceId}>
              <td>{sobject}</td>
              <th scope="row">{name}</th>
              <td>{sourceId}</td>
              <td>
                {candidateTargetIds.length > 1 ? (
                  <ResolutionCombobox
                    label={`Target record to use for ${name}`}
                    noResolutionLabel={`Leave the lookup empty (${candidateTargetIds.length} possible matches)`}
                    items={candidateTargetIds.map((targetId) => ({ id: targetId, label: targetId, value: targetId }))}
                    resolution={resolutions[sourceId]}
                    onResolve={(resolution) => onResolve(sourceId, resolution)}
                  />
                ) : (
                  <TargetIdInput
                    label={`Target record Id to use for ${name}`}
                    value={getResolutionValue(resolutions[sourceId])}
                    onCommit={(targetId) => onResolve(sourceId, toResolution(targetId))}
                  />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <CappedNote total={referencePlans.length} />
    </div>
  );
};

/** Commits on blur rather than on every keystroke, because each change rebuilds the whole plan */
const TargetIdInput = ({ label, value, onCommit }: { label: string; value: string; onCommit: (targetId: string) => void }) => {
  const [draft, setDraft] = useState(value);
  const trimmedDraft = draft.trim();
  const isInvalid = !!trimmedDraft && !SALESFORCE_ID_RGX.test(trimmedDraft);
  return (
    <>
      <input
        className="slds-input"
        aria-label={label}
        aria-invalid={isInvalid}
        placeholder="Paste a record Id, or leave empty"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => !isInvalid && trimmedDraft !== value && onCommit(trimmedDraft)}
      />
      {isInvalid && <p className="slds-text-color_error">Enter a 15 or 18 character record Id</p>}
    </>
  );
};
