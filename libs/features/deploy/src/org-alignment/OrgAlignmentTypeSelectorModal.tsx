import { css } from '@emotion/react';
import { buildDescribeMetadataMap, getMetadataLabelFromFullName, METADATA_TYPES_TO_OMIT } from '@jetstream/connected-ui';
import { describeMetadata } from '@jetstream/shared/data';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { getErrorMessage, orderValues } from '@jetstream/shared/utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { Badge, Checkbox, DropDown, Grid, Modal, ScopedNotification, SearchInput, Spinner, Tooltip } from '@jetstream/ui';
import { FunctionComponent, useEffect, useMemo, useRef, useState } from 'react';
import { getMetadataTypeComparability } from './orgAlignmentMetadataClassification';
import { ORG_ALIGNMENT_TYPE_PRESETS } from './orgAlignmentTypePresets';

const isComparable = (metadataType: string) => getMetadataTypeComparability(metadataType).comparable;

export interface OrgAlignmentTypeSelectorModalProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  /** Null selects every type that can be compared */
  initialSelectedTypes: string[] | null;
  onApply: (selectedTypes: string[]) => void;
  onClose: () => void;
}

export const OrgAlignmentTypeSelectorModal: FunctionComponent<OrgAlignmentTypeSelectorModalProps> = ({
  sourceOrg,
  targetOrg,
  initialSelectedTypes,
  onApply,
  onClose,
}) => {
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [availableTypes, setAvailableTypes] = useState<string[]>([]);
  const [selectedSet, setSelectedSet] = useState<Set<string>>(() => new Set(initialSelectedTypes ?? []));
  // Applied once the types are known, the user cannot select anything before that
  const selectAllOnLoadRef = useRef(initialSelectedTypes === null);
  const [searchTerm, setSearchTerm] = useState('');

  useEffect(() => {
    let active = true;
    Promise.all([describeMetadata(sourceOrg), describeMetadata(targetOrg)])
      .then(([{ data: sourceDescribe }, { data: targetDescribe }]) => {
        if (!active) {
          return;
        }
        const sourceMap = buildDescribeMetadataMap(sourceDescribe);
        const targetMap = buildDescribeMetadataMap(targetDescribe);
        const allTypes = orderValues(
          Array.from(new Set([...Object.keys(sourceMap), ...Object.keys(targetMap)])).filter((type) => !METADATA_TYPES_TO_OMIT.has(type)),
        );
        setErrorMessage(null);
        setAvailableTypes(allTypes);
        if (selectAllOnLoadRef.current) {
          selectAllOnLoadRef.current = false;
          setSelectedSet(new Set(allTypes.filter(isComparable)));
        } else {
          // Common and saved selections can hold types that neither org has, or that are skipped anyway
          const availableTypesSet = new Set(allTypes);
          setSelectedSet((previous) => new Set(Array.from(previous).filter((type) => availableTypesSet.has(type) && isComparable(type))));
        }
      })
      .catch((ex) => {
        if (!active) {
          return;
        }
        setErrorMessage(getErrorMessage(ex));
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [sourceOrg, targetOrg]);

  const filteredTypes = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();
    if (!query) {
      return availableTypes;
    }
    return availableTypes.filter((type) => {
      const label = getMetadataLabelFromFullName(type).toLowerCase();
      return type.toLowerCase().includes(query) || label.includes(query);
    });
  }, [availableTypes, searchTerm]);

  function toggleType(type: string, checked: boolean) {
    setSelectedSet((previous) => {
      const next = new Set(previous);
      if (checked) {
        next.add(type);
      } else {
        next.delete(type);
      }
      return next;
    });
  }

  const selectableTypes = useMemo(() => filteredTypes.filter(isComparable), [filteredTypes]);
  const filteredSelectedCount = useMemo(
    () => selectableTypes.filter((type) => selectedSet.has(type)).length,
    [selectableTypes, selectedSet],
  );
  const allFilteredSelected = selectableTypes.length > 0 && filteredSelectedCount === selectableTypes.length;

  /** Applies to the types matching the filter only, anything selected outside of the filter is left alone */
  function toggleAllFiltered(checked: boolean) {
    setSelectedSet((previous) => {
      const next = new Set(previous);
      selectableTypes.forEach((type) => (checked ? next.add(type) : next.delete(type)));
      return next;
    });
  }

  function handleSelectPreset(presetId: string) {
    const preset = ORG_ALIGNMENT_TYPE_PRESETS.find(({ id }) => id === presetId);
    const availableSet = new Set(availableTypes);
    setSelectedSet(new Set(preset?.metadataTypes.filter((type) => availableSet.has(type) && isComparable(type))));
  }

  function handleClear() {
    setSelectedSet(new Set());
  }

  return (
    <Modal
      header="Select Metadata Types to Compare"
      tagline="Choose the metadata types to compare. Types marked Not Compared are specific to each org and cannot be selected."
      size="md"
      footer={
        <Grid align="spread" verticalAlign="center">
          <div className="slds-text-body_small slds-text-color_weak">
            {formatNumber(selectedSet.size)} metadata {selectedSet.size === 1 ? 'type' : 'types'} selected
          </div>
          <Grid>
            <button type="button" className="slds-button slds-button_neutral" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="slds-button slds-button_brand"
              disabled={loading || selectedSet.size === 0}
              onClick={() => onApply(orderValues(Array.from(selectedSet)))}
            >
              Apply Selection
            </button>
          </Grid>
        </Grid>
      }
      onClose={onClose}
    >
      <div className="slds-is-relative">
        {loading && <Spinner />}
        {errorMessage && (
          <ScopedNotification theme="error" className="slds-m-bottom_small">
            The metadata types could not be loaded: {errorMessage}
          </ScopedNotification>
        )}
        <Grid align="spread" verticalAlign="center" wrap className="slds-m-bottom_small">
          <div className="slds-grow slds-m-right_small">
            <SearchInput
              id="org-alignment-type-search"
              placeholder="Filter metadata types..."
              value={searchTerm}
              onChange={(value) => setSearchTerm(value || '')}
            />
          </div>
          <DropDown
            className="slds-m-right_x-small"
            position="right"
            buttonClassName="slds-button slds-button_neutral"
            buttonContent="Replace with Preset"
            disabled={loading}
            items={ORG_ALIGNMENT_TYPE_PRESETS.map(({ id, label }) => ({ id, value: label }))}
            onSelected={handleSelectPreset}
          />
          <button type="button" className="slds-button slds-button_neutral" onClick={handleClear} disabled={loading}>
            Clear
          </button>
        </Grid>

        <div
          className="slds-box slds-box_x-small slds-scrollable_y"
          css={css`
            max-height: 50vh;
            min-height: 240px;
          `}
        >
          {filteredTypes.length === 0 && !loading && (
            <div className="slds-p-around_medium slds-text-align_center slds-text-color_weak">No metadata types match your filter.</div>
          )}
          {selectableTypes.length > 0 && (
            <div className="slds-p-vertical_xx-small slds-border_bottom">
              <Checkbox
                id="org-alignment-type-select-all"
                label={
                  searchTerm.trim()
                    ? `Select all ${formatNumber(selectableTypes.length)} matching types`
                    : `Select all ${formatNumber(selectableTypes.length)} types`
                }
                checked={allFilteredSelected}
                indeterminate={filteredSelectedCount > 0 && !allFilteredSelected}
                disabled={loading}
                onChange={toggleAllFiltered}
              />
            </div>
          )}
          <ul className="slds-has-dividers_bottom">
            {filteredTypes.map((type) => {
              const label = getMetadataLabelFromFullName(type);
              const comparability = getMetadataTypeComparability(type);
              return (
                <li key={type} className="slds-item slds-p-vertical_xx-small">
                  <Grid align="spread" verticalAlign="center">
                    <Checkbox
                      id={`org-alignment-type-${type}`}
                      label={
                        <span>
                          <strong>{label}</strong>
                          {label !== type && <span className="slds-text-color_weak slds-m-left_xx-small">({type})</span>}
                        </span>
                      }
                      checked={selectedSet.has(type)}
                      disabled={!comparability.comparable}
                      onChange={(checked) => toggleType(type, checked)}
                    />
                    {!comparability.comparable && (
                      <Tooltip id={`uncomparable-type-tip-${type}`} content={comparability.reason || 'Cannot be compared reliably'}>
                        <Badge type="light">Not Compared</Badge>
                      </Tooltip>
                    )}
                  </Grid>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </Modal>
  );
};

export default OrgAlignmentTypeSelectorModal;
