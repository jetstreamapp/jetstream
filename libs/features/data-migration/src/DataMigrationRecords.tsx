import { describeGlobal } from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { ListItem, SalesforceOrgUi } from '@jetstream/types';
import { ComboboxWithItems, Grid, ScopedNotification, Spinner } from '@jetstream/ui';
import { OrgsCombobox } from '@jetstream/ui-core';
import { useEffect, useMemo, useState } from 'react';
import { fetchRootRecords, type RootRecordsResult } from './data-migration-fetch';
import { MIGRATION_MAX_ROOT_RECORDS, ROOT_NODE_ID, type MigrationSelectionNode } from './data-migration-types';
import { getNameField, getOrgLabel, getTargetOrgBlockReason } from './data-migration-utils';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { MigrationGrid, toGridValue, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';
import { RelatedObjectsPicker } from './RelatedObjectsPicker';

const MAX_PREVIEW_COLUMNS = 12;

/** What the user wants to migrate: which records, from which object, into which org */
export interface MigrationSelection {
  targetOrg: SalesforceOrgUi | null;
  rootSobject: string | null;
  where: string;
  limit: number;
  /** The records found by the filter, which the user picks from */
  root: RootRecordsResult | null;
  selectedRootIds: Set<string>;
  relatedNodes: MigrationSelectionNode[];
}

interface DataMigrationRecordsProps {
  sourceOrg: SalesforceOrgUi;
  orgs: SalesforceOrgUi[];
  selection: MigrationSelection;
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  onChange: (selection: MigrationSelection) => void;
  onContinue: () => void;
}

/** The name, then the fields that actually hold data, so the user can recognize the records they are picking */
function getPreviewColumns({ sourceDescribe, records }: RootRecordsResult): MigrationGridColumn[] {
  const nameField = getNameField(sourceDescribe);
  const populatedFields = sourceDescribe.fields.filter(
    ({ name }) => name !== nameField && name !== 'Id' && records.some((record) => record[name] !== null && record[name] !== undefined),
  );
  return [
    ...(nameField
      ? [{ key: nameField, label: sourceDescribe.fields.find(({ name }) => name === nameField)?.label ?? nameField, width: 250 }]
      : []),
    { key: 'Id', label: 'Id', width: 180 },
    ...populatedFields.slice(0, MAX_PREVIEW_COLUMNS).map(({ name, label }) => ({ key: name, label })),
  ];
}

export const DataMigrationRecords = ({
  sourceOrg,
  orgs,
  selection,
  headerActions,
  canWrite,
  writeDeniedReason,
  onChange,
  onContinue,
}: DataMigrationRecordsProps) => {
  const [objectItems, setObjectItems] = useState<ListItem[]>([]);
  const [loadingObjects, setLoadingObjects] = useState(false);
  const [loadingRecords, setLoadingRecords] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recordFilter, setRecordFilter] = useState('');
  const { targetOrg, rootSobject, where, limit, root, selectedRootIds, relatedNodes } = selection;

  const targetOptions = useMemo(() => orgs.filter(({ uniqueId }) => uniqueId !== sourceOrg.uniqueId), [orgs, sourceOrg.uniqueId]);
  const blockReason = getTargetOrgBlockReason(sourceOrg, targetOrg);

  useEffect(() => {
    let cancelled = false;
    setLoadingObjects(true);
    describeGlobal(sourceOrg)
      .then(
        ({ data }) =>
          !cancelled &&
          setObjectItems(
            data.sobjects
              .filter(({ queryable, createable }) => queryable && createable)
              .map(({ name, label }) => ({ id: name, label: `${label} (${name})`, value: name })),
          ),
      )
      .catch((ex) => !cancelled && setError(getErrorMessage(ex)))
      .finally(() => !cancelled && setLoadingObjects(false));
    return () => {
      cancelled = true;
    };
  }, [sourceOrg]);

  const previewColumns = useMemo(() => (root ? getPreviewColumns(root) : []), [root]);
  const previewRows = useMemo(
    (): MigrationGridRow[] =>
      (root?.records ?? []).map((record) => ({
        _key: record.Id,
        ...Object.fromEntries(previewColumns.map(({ key }) => [key, toGridValue(record[key])])),
      })),
    [root, previewColumns],
  );

  /** The records found depend on the target (its fields decide what is read), the object and the filter */
  function resetRecords(change: Partial<MigrationSelection>) {
    onChange({ ...selection, ...change, root: null, selectedRootIds: new Set(), relatedNodes: [] });
  }

  async function findRecords() {
    if (!targetOrg || !rootSobject) {
      return;
    }
    setError(null);
    setLoadingRecords(true);
    try {
      const result = await fetchRootRecords({ sourceOrg, targetOrg, sobject: rootSobject, where, limit });
      onChange({ ...selection, root: result, selectedRootIds: new Set(result.records.map(({ Id }) => Id)), relatedNodes: [] });
    } catch (ex) {
      setError(getErrorMessage(ex));
    } finally {
      setLoadingRecords(false);
    }
  }

  const canFindRecords = !!targetOrg && !blockReason && !!rootSobject && limit > 0 && limit <= MIGRATION_MAX_ROOT_RECORDS;
  const canContinue = canWrite && !!root && selectedRootIds.size > 0 && !blockReason;

  return (
    <div className="slds-p-around_small">
      {(loadingObjects || loadingRecords) && <Spinner />}
      {error && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {error}
        </ScopedNotification>
      )}

      <Grid gutters wrap>
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-2">
          <span className="slds-form-element__label">Source org (read only)</span>
          <div className="slds-form-element__static">{getOrgLabel(sourceOrg)}</div>
          <p className="slds-text-body_small slds-text-color_weak">Change the selected org in the header to use a different source.</p>
        </div>
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-2">
          <OrgsCombobox
            orgs={targetOptions}
            selectedOrg={targetOrg}
            label="Target org"
            hideLabel={false}
            isRequired
            placeholder="Select a target org"
            helpText="Records are created or updated in this org. The source org is only ever read."
            onSelected={(org) => resetRecords({ targetOrg: org })}
          />
          {!targetOptions.length && <p className="slds-text-color_weak slds-m-top_xx-small">Connect another org to use as a target.</p>}
          {blockReason && <p className="slds-text-color_error slds-m-top_xx-small">{blockReason}</p>}
        </div>
      </Grid>

      <Grid gutters wrap verticalAlign="end" className="slds-m-top_small">
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
          <ComboboxWithItems
            comboboxProps={{ label: 'Object to migrate', isRequired: true, placeholder: 'Select an object', itemLength: 7 }}
            items={objectItems}
            selectedItemId={rootSobject}
            onSelected={({ id }) => resetRecords({ rootSobject: id })}
          />
        </div>
        <div className="slds-col slds-grow">
          <label className="slds-form-element__label" htmlFor="migration-where">
            Filter (SOQL WHERE clause, optional)
          </label>
          <input
            id="migration-where"
            className="slds-input"
            placeholder="Industry = 'Technology' ORDER BY CreatedDate DESC"
            value={where}
            onChange={(event) => resetRecords({ where: event.target.value })}
            onKeyDown={(event) => event.key === 'Enter' && canFindRecords && findRecords()}
          />
        </div>
        <div className="slds-col slds-grow-none" style={{ width: '9rem' }}>
          <label className="slds-form-element__label" htmlFor="migration-limit">
            Up to (max {MIGRATION_MAX_ROOT_RECORDS})
          </label>
          <input
            id="migration-limit"
            type="number"
            className="slds-input"
            min={1}
            max={MIGRATION_MAX_ROOT_RECORDS}
            value={limit}
            onChange={(event) => resetRecords({ limit: Number(event.target.value) })}
          />
        </div>
        <div className="slds-col slds-grow-none">
          <button className="slds-button slds-button_neutral" disabled={!canFindRecords || loadingRecords} onClick={findRecords}>
            Find records
          </button>
        </div>
      </Grid>

      {root && rootSobject && (
        <>
          <Grid align="spread" verticalAlign="end" className="slds-m-top_medium slds-m-bottom_x-small">
            <div>
              <h3 className="slds-text-heading_small">Records to migrate</h3>
              <p className="slds-text-color_weak">
                {selectedRootIds.size.toLocaleString()} of {root.records.length.toLocaleString()} {rootSobject} records selected. Untick
                anything you do not want to migrate.
              </p>
            </div>
            <input
              className="slds-input"
              style={{ width: '16rem' }}
              aria-label="Search the records that were found"
              placeholder="Search these records"
              value={recordFilter}
              onChange={(event) => setRecordFilter(event.target.value)}
            />
          </Grid>
          {root.records.length === 0 ? (
            <p className="slds-text-color_weak">No records matched. Change the filter and try again.</p>
          ) : (
            <MigrationGrid
              columns={previewColumns}
              rows={previewRows}
              quickFilterText={recordFilter}
              selectedKeys={selectedRootIds}
              onSelectedKeysChange={(keys) => onChange({ ...selection, selectedRootIds: keys })}
            />
          )}

          <h3 className="slds-text-heading_small slds-m-top_medium">Related records to bring along</h3>
          <p className="slds-text-color_weak slds-m-bottom_x-small">
            Optional. Lookups to records you do not bring along are not lost: in the next step you choose how they are matched to records
            that already exist in the target org.
          </p>
          <RelatedObjectsPicker
            sourceOrg={sourceOrg}
            nodeId={ROOT_NODE_ID}
            sobject={rootSobject}
            describe={root.sourceDescribe}
            selectedNodes={relatedNodes}
            onChange={(nodes) => onChange({ ...selection, relatedNodes: nodes })}
          />
        </>
      )}

      <HeaderActionsPortal container={headerActions}>
        <button
          className="slds-button slds-button_brand"
          disabled={!canContinue}
          title={canWrite ? undefined : writeDeniedReason}
          onClick={onContinue}
        >
          Continue to mapping
        </button>
      </HeaderActionsPortal>
    </div>
  );
};
