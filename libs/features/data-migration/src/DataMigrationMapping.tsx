import { getErrorMessage } from '@jetstream/shared/utils';
import type { Field, ListItem, SalesforceOrgUi, UiTabSection } from '@jetstream/types';
import { ComboboxWithItems, Grid, Icon, Radio, RadioGroup, ScopedNotification, Spinner, Tabs } from '@jetstream/ui';
import { useEffect, useMemo, useState } from 'react';
import { getDefaultSettings, getObjectSettings } from './data-migration-datasets';
import { fetchMigrationData } from './data-migration-fetch';
import type {
  MigrationData,
  MigrationObjectData,
  MigrationObjectSettings,
  MigrationOnMatch,
  MigrationReferenceGroup,
  MigrationSettings,
} from './data-migration-types';
import { getFieldMapping, getMatchFieldOptions, getOrgLabel } from './data-migration-utils';
import type { MigrationSelection } from './DataMigrationRecords';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { MigrationGrid, type MigrationGridRow } from './MigrationGrid';

const FIELD_COLUMNS = [
  { key: 'label', label: 'Field', width: 260 },
  { key: 'name', label: 'API name', width: 260 },
  { key: 'type', label: 'Type', width: 130 },
  { key: 'populated', label: 'Records with a value', width: 170 },
];
const REFERENCES_TAB_ID = '__references__';
/** Combobox item for "do not match", since an item needs an id */
const NO_MATCH_FIELD_ID = '__none__';

function getMatchFieldItems(noMatchLabel: string, matchFieldOptions: Field[]): ListItem[] {
  return [
    { id: NO_MATCH_FIELD_ID, label: noMatchLabel, value: NO_MATCH_FIELD_ID },
    ...matchFieldOptions.map(({ name, label, externalId }) => ({
      id: name,
      label: `${label} (${name})${externalId ? ' - External Id' : ''}`,
      value: name,
    })),
  ];
}

interface DataMigrationMappingProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  selection: MigrationSelection;
  /** Kept by the parent, so coming back from the review does not read everything again */
  data: MigrationData | null;
  settings: MigrationSettings | null;
  headerActions: HTMLElement | null;
  onDataLoaded: (data: MigrationData, settings: MigrationSettings) => void;
  onSettingsChange: (settings: MigrationSettings) => void;
  onBack: () => void;
  onContinue: () => void;
}

/** Reads the related records, then lets the user decide which fields move and how records are matched */
export const DataMigrationMapping = ({
  sourceOrg,
  targetOrg,
  selection,
  data,
  settings,
  headerActions,
  onDataLoaded,
  onSettingsChange,
  onBack,
  onContinue,
}: DataMigrationMappingProps) => {
  const [progress, setProgress] = useState('Starting');
  const [error, setError] = useState<string | null>(null);
  const hasData = !!data;

  useEffect(() => {
    if (hasData || !selection.root) {
      return;
    }
    let cancelled = false;
    fetchMigrationData({
      sourceOrg,
      targetOrg,
      root: selection.root,
      selectedRootIds: selection.selectedRootIds,
      relatedNodes: selection.relatedNodes,
      onProgress: (message) => !cancelled && setProgress(message),
    })
      .then((result) => !cancelled && onDataLoaded(result, getDefaultSettings(result)))
      .catch((ex) => !cancelled && setError(getErrorMessage(ex)));
    return () => {
      cancelled = true;
    };
    // The selection cannot change while this step is shown, and the parent clears `data` whenever it does
  }, [hasData, sourceOrg, targetOrg, selection, onDataLoaded]);

  const tabs = useMemo((): UiTabSection[] => {
    if (!data || !settings) {
      return [];
    }
    const objectTabs = data.objects.map((object) => ({
      id: object.sobject,
      title: `${object.sobject} (${object.records.length.toLocaleString()})`,
      content: (
        <ObjectMapping
          object={object}
          objectSettings={getObjectSettings(settings, object.sobject)}
          targetLabel={getOrgLabel(targetOrg)}
          onChange={(objectSettings) =>
            onSettingsChange({ ...settings, objects: { ...settings.objects, [object.sobject]: objectSettings } })
          }
        />
      ),
    }));
    if (!data.referenceGroups.length) {
      return objectTabs;
    }
    return [
      ...objectTabs,
      {
        id: REFERENCES_TAB_ID,
        title: `Records not being migrated (${data.referenceGroups.length})`,
        content: (
          <ReferenceMapping
            referenceGroups={data.referenceGroups}
            referenceMatchFields={settings.referenceMatchFields}
            targetLabel={getOrgLabel(targetOrg)}
            onChange={(referenceMatchFields) => onSettingsChange({ ...settings, referenceMatchFields })}
          />
        ),
      },
    ];
  }, [data, settings, targetOrg, onSettingsChange]);

  return (
    <div className="slds-p-around_small">
      {!data && !error && (
        <div className="slds-is-relative slds-p-around_large">
          <Spinner />
          <p className="slds-text-align_center slds-m-top_large">{progress}…</p>
        </div>
      )}
      {error && <ScopedNotification theme="error">{error}</ScopedNotification>}

      {data && settings && (
        <>
          <p className="slds-m-bottom_small">
            <strong>{data.totalRecords.toLocaleString()}</strong> records were read from {getOrgLabel(sourceOrg)}. For each object, choose
            the fields to copy and what happens when a record already exists in {getOrgLabel(targetOrg)}.
          </p>
          <Tabs position="vertical" tabs={tabs} initialActiveId={data.objects[0]?.sobject} />
        </>
      )}

      <HeaderActionsPortal container={headerActions}>
        <button className="slds-button slds-button_neutral" onClick={onBack}>
          <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
          Go Back
        </button>
        <button className="slds-button slds-button_brand" disabled={!data || !settings} onClick={onContinue}>
          Continue to review
        </button>
      </HeaderActionsPortal>
    </div>
  );
};

interface ObjectMappingProps {
  object: MigrationObjectData;
  objectSettings: MigrationObjectSettings;
  targetLabel: string;
  onChange: (objectSettings: MigrationObjectSettings) => void;
}

const ObjectMapping = ({ object, objectSettings, targetLabel, onChange }: ObjectMappingProps) => {
  const { sobject, sourceDescribe, targetDescribe, records } = object;
  const [fieldFilter, setFieldFilter] = useState('');
  const mapping = useMemo(() => getFieldMapping(sourceDescribe, targetDescribe), [sourceDescribe, targetDescribe]);
  const matchFieldItems = useMemo(
    () => getMatchFieldItems('Do not look - always create new records', getMatchFieldOptions(sourceDescribe, targetDescribe)),
    [sourceDescribe, targetDescribe],
  );

  const populatedCountByField = useMemo(() => {
    const counts: Record<string, number> = {};
    mapping.copy.forEach(({ field }) => {
      counts[field.name] = records.filter((record) => record[field.name] !== null && record[field.name] !== undefined).length;
    });
    return counts;
  }, [mapping, records]);

  const fieldRows = useMemo(
    (): MigrationGridRow[] =>
      mapping.copy.map(({ field }) => ({
        _key: field.name,
        label: field.label,
        name: field.name,
        type: field.type,
        populated: `${populatedCountByField[field.name].toLocaleString()} of ${records.length.toLocaleString()}`,
      })),
    [mapping, populatedCountByField, records.length],
  );

  const allFieldNames = useMemo(() => mapping.copy.map(({ field }) => field.name), [mapping]);
  const selectedFieldNames = useMemo(() => {
    const excludedFields = new Set(objectSettings.excludedFields);
    return new Set(allFieldNames.filter((fieldName) => !excludedFields.has(fieldName)));
  }, [allFieldNames, objectSettings.excludedFields]);

  function setSelectedFields(selectedNames: Set<string>) {
    onChange({ ...objectSettings, excludedFields: allFieldNames.filter((fieldName) => !selectedNames.has(fieldName)) });
  }

  return (
    <div className="slds-p-horizontal_small">
      <h3 className="slds-text-heading_small">When a {sobject} record already exists</h3>
      <div className="slds-m-top_x-small" style={{ maxWidth: '32rem' }}>
        <ComboboxWithItems
          comboboxProps={{ label: `Find existing records in ${targetLabel} by` }}
          items={matchFieldItems}
          selectedItemId={objectSettings.matchField ?? NO_MATCH_FIELD_ID}
          onSelected={({ id }) => onChange({ ...objectSettings, matchField: id === NO_MATCH_FIELD_ID ? null : id })}
        />
      </div>
      {objectSettings.matchField && (
        <RadioGroup className="slds-m-top_x-small" label="When a match is found">
          <Radio
            name={`on-match-${sobject}`}
            label="Update the existing record with the values from the source"
            value="update"
            checked={objectSettings.onMatch === 'update'}
            onChange={(value) => onChange({ ...objectSettings, onMatch: value as MigrationOnMatch })}
          />
          <Radio
            name={`on-match-${sobject}`}
            label="Leave the existing record unchanged, and link the other records to it"
            value="useExisting"
            checked={objectSettings.onMatch === 'useExisting'}
            onChange={(value) => onChange({ ...objectSettings, onMatch: value as MigrationOnMatch })}
          />
        </RadioGroup>
      )}

      <Grid align="spread" verticalAlign="end" className="slds-m-top_medium slds-m-bottom_x-small">
        <div>
          <h3 className="slds-text-heading_small">Fields to copy</h3>
          <p className="slds-text-color_weak">
            {selectedFieldNames.size} of {allFieldNames.length} fields selected. Empty values are never copied.
          </p>
        </div>
        <Grid verticalAlign="center">
          <button className="slds-button" onClick={() => setSelectedFields(new Set(allFieldNames))}>
            Select all
          </button>
          <button className="slds-button slds-m-left_small" onClick={() => setSelectedFields(new Set())}>
            Select none
          </button>
          <button
            className="slds-button slds-m-left_small slds-m-right_small"
            title="Select only the fields that have a value on at least one of these records"
            onClick={() => setSelectedFields(new Set(allFieldNames.filter((fieldName) => populatedCountByField[fieldName] > 0)))}
          >
            Only fields with data
          </button>
          <input
            className="slds-input"
            style={{ width: '14rem' }}
            aria-label={`Search ${sobject} fields`}
            placeholder="Search fields"
            value={fieldFilter}
            onChange={(event) => setFieldFilter(event.target.value)}
          />
        </Grid>
      </Grid>
      <MigrationGrid
        columns={FIELD_COLUMNS}
        rows={fieldRows}
        quickFilterText={fieldFilter}
        selectedKeys={selectedFieldNames}
        onSelectedKeysChange={setSelectedFields}
      />

      {mapping.skipped.length > 0 && (
        <details className="slds-m-top_small">
          <summary>{mapping.skipped.length} fields cannot be copied</summary>
          <ul className="slds-list_dotted slds-m-top_x-small">
            {mapping.skipped.map(({ fieldName, label, reason }) => (
              <li key={fieldName}>
                {label} ({fieldName}): {reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
};

interface ReferenceMappingProps {
  referenceGroups: MigrationReferenceGroup[];
  referenceMatchFields: MigrationSettings['referenceMatchFields'];
  targetLabel: string;
  onChange: (referenceMatchFields: MigrationSettings['referenceMatchFields']) => void;
}

const ReferenceMapping = ({ referenceGroups, referenceMatchFields, targetLabel, onChange }: ReferenceMappingProps) => {
  return (
    <div className="slds-p-horizontal_small">
      <h3 className="slds-text-heading_small">Records that are looked up to, but not migrated</h3>
      <p className="slds-text-color_weak slds-m-bottom_small">
        Record Ids are different in every org, so these lookups are re-pointed at the record in {targetLabel} that has the same value in the
        field you choose here. You review the result, and fix anything that could not be matched, in the next step. Users and record types
        are matched automatically.
      </p>
      <table className="slds-table slds-table_bordered slds-table_cell-buffer">
        <thead>
          <tr className="slds-line-height_reset">
            <th scope="col">Object</th>
            <th scope="col">Records</th>
            <th scope="col">Used by</th>
            <th scope="col">Match records by</th>
          </tr>
        </thead>
        <tbody>
          {referenceGroups.map(({ sobject, label, existsInTarget, matchFieldOptions, records, usedBy }) => (
            <tr key={sobject}>
              <th scope="row">
                {label} ({sobject})
              </th>
              <td>{records.length.toLocaleString()}</td>
              <td>{usedBy.map((item) => `${item.sobject}.${item.fieldName}`).join(', ')}</td>
              <td>
                {!existsInTarget && <span className="slds-text-color_weak">Not available in the target org</span>}
                {existsInTarget && (
                  <ComboboxWithItems
                    comboboxProps={{ label: `Match ${sobject} records by`, hideLabel: true }}
                    items={getMatchFieldItems('Do not match - leave these lookups empty', matchFieldOptions)}
                    selectedItemId={referenceMatchFields[sobject] ?? NO_MATCH_FIELD_ID}
                    onSelected={({ id }) => onChange({ ...referenceMatchFields, [sobject]: id === NO_MATCH_FIELD_ID ? null : id })}
                  />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
