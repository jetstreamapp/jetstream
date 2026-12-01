import { describeSObject } from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DescribeSObjectResult, SalesforceOrgUi } from '@jetstream/types';
import { Checkbox, Grid, Spinner } from '@jetstream/ui';
import { useEffect, useMemo, useState } from 'react';
import type { MigrationSelectionNode } from './data-migration-types';
import { getRelatedObjectOptions, type RelatedObjectOption, removeSelectionNode } from './data-migration-utils';

/** Following relationships further than this makes the record count very hard to predict */
const MAX_DEPTH = 3;

interface RelatedObjectsPickerProps {
  sourceOrg: SalesforceOrgUi;
  /** The node whose related objects are being offered */
  nodeId: string;
  sobject: string;
  /** Provided for the root object, which is already described. Other objects are described on demand. */
  describe?: DescribeSObjectResult;
  selectedNodes: MigrationSelectionNode[];
  depth?: number;
  onChange: (nodes: MigrationSelectionNode[]) => void;
}

/**
 * Lets the user bring related records along: parents the records depend on, and children that hang off them.
 * Every selected object can be expanded to pick its own related objects, which is how grandchildren are reached.
 */
export const RelatedObjectsPicker = ({
  sourceOrg,
  nodeId,
  sobject,
  describe: providedDescribe,
  selectedNodes,
  depth = 1,
  onChange,
}: RelatedObjectsPickerProps) => {
  const [loadedDescribe, setLoadedDescribe] = useState<DescribeSObjectResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [childFilter, setChildFilter] = useState('');
  const [expandedNodeIds, setExpandedNodeIds] = useState<Set<string>>(() => new Set());
  const describe = providedDescribe ?? loadedDescribe;

  useEffect(() => {
    if (providedDescribe) {
      return;
    }
    let cancelled = false;
    describeSObject(sourceOrg, sobject)
      .then(({ data }) => !cancelled && setLoadedDescribe(data))
      .catch((ex) => !cancelled && setError(getErrorMessage(ex)));
    return () => {
      cancelled = true;
    };
  }, [sourceOrg, sobject, providedDescribe]);

  const { parents, children } = useMemo(
    () => (describe ? getRelatedObjectOptions(describe, nodeId) : { parents: [], children: [] }),
    [describe, nodeId],
  );
  const selectedNodeIds = useMemo(() => new Set(selectedNodes.map(({ id }) => id)), [selectedNodes]);
  const visibleChildren = children.filter(
    ({ label, node }) => selectedNodeIds.has(node.id) || label.toLowerCase().includes(childFilter.trim().toLowerCase()),
  );

  function toggleNode(node: MigrationSelectionNode, checked: boolean) {
    onChange(checked ? [...selectedNodes, node] : removeSelectionNode(selectedNodes, node.id));
  }

  function toggleExpanded(expandNodeId: string) {
    const nextExpandedNodeIds = new Set(expandedNodeIds);
    if (!nextExpandedNodeIds.delete(expandNodeId)) {
      nextExpandedNodeIds.add(expandNodeId);
    }
    setExpandedNodeIds(nextExpandedNodeIds);
  }

  function renderOption({ node, label }: RelatedObjectOption) {
    const isSelected = selectedNodeIds.has(node.id);
    const isExpanded = expandedNodeIds.has(node.id);
    return (
      <div key={node.id}>
        <Grid verticalAlign="center">
          <Checkbox id={`related-${node.id}`} label={label} checked={isSelected} onChange={(checked) => toggleNode(node, checked)} />
          {isSelected && depth < MAX_DEPTH && (
            <button className="slds-button slds-m-left_x-small" aria-expanded={isExpanded} onClick={() => toggleExpanded(node.id)}>
              {isExpanded ? 'Hide' : 'Add'} records related to {node.sobject}
            </button>
          )}
        </Grid>
        {isSelected && isExpanded && (
          <div className="slds-m-left_large slds-p-left_small slds-m-bottom_small slds-border_left">
            <RelatedObjectsPicker
              sourceOrg={sourceOrg}
              nodeId={node.id}
              sobject={node.sobject}
              selectedNodes={selectedNodes}
              depth={depth + 1}
              onChange={onChange}
            />
          </div>
        )}
      </div>
    );
  }

  if (error) {
    return <p className="slds-text-color_error">{error}</p>;
  }
  if (!describe) {
    return (
      <div className="slds-is-relative slds-p-around_medium">
        <Spinner size="small" />
      </div>
    );
  }

  return (
    <Grid gutters wrap>
      <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-2">
        <h4 className="slds-text-title_caps slds-m-bottom_xx-small">Parents ({sobject} looks up to these)</h4>
        {!parents.length && <p className="slds-text-color_weak">None available</p>}
        {parents.map(renderOption)}
      </div>
      <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-2">
        <h4 className="slds-text-title_caps slds-m-bottom_xx-small">Children (these look up to {sobject})</h4>
        {!children.length && <p className="slds-text-color_weak">None available</p>}
        {children.length > 8 && (
          <input
            className="slds-input slds-m-bottom_x-small"
            aria-label={`Filter ${sobject} child objects`}
            placeholder="Filter child objects"
            value={childFilter}
            onChange={(event) => setChildFilter(event.target.value)}
          />
        )}
        <div style={{ maxHeight: '16rem', overflowY: 'auto' }}>{visibleChildren.map(renderOption)}</div>
      </div>
    </Grid>
  );
};
