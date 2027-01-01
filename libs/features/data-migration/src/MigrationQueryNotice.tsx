import type { ScopeNode } from '@jetstream/data-migration-engine';
import { ScopedNotification } from '@jetstream/ui';
import isEqual from 'lodash/isEqual';
import isNil from 'lodash/isNil';
import omitBy from 'lodash/omitBy';
import { useMemo } from 'react';
import type { QuerySelection } from './query-selection';

interface MigrationQueryNoticeProps {
  selection: QuerySelection;
  /** The starting object as it is now. Null once it was removed or changed to another object. */
  root: ScopeNode | null;
}

/** Which of the records from Query Results are still selected */
function describeSelected({ sobject, recordCount, roots: [initialRoot] }: QuerySelection, { via }: ScopeNode) {
  const records = `${recordCount.toLocaleString()} ${sobject} ${recordCount === 1 ? 'record' : 'records'}`;
  const initialIds = (initialRoot.via.kind === 'root' && initialRoot.via.ids) || [];
  const ids = (via.kind === 'root' && via.ids) || null;
  if (!ids) {
    return {
      isUsed: false,
      text: `The ${records} selected in Query Results are not used, because the records are selected by filter. Choose Record Ids to use them again.`,
    };
  }
  const fromQuery = new Set(initialIds);
  const kept = ids === initialIds ? ids.length : ids.filter((id) => fromQuery.has(id)).length;
  const added = ids.length - kept;
  const others = added ? ` and ${added.toLocaleString()} other ${added === 1 ? 'Id' : 'Ids'}` : '';
  const share = kept === recordCount ? '' : `${kept ? kept.toLocaleString() : 'None'} of the `;
  return { isUsed: kept > 0, text: `${share}${records} selected in Query Results${others}.` };
}

/** Whether the children that came with the query are still read as it said. One that was removed is not read at all. */
function hasQueryFilters({ children }: ScopeNode, queried: ScopeNode): boolean {
  return queried.children.every((queriedChild) => {
    const child = children.find(({ id }) => id === queriedChild.id);
    return !child || (isEqual(omitBy(child.via, isNil), omitBy(queriedChild.via, isNil)) && hasQueryFilters(child, queriedChild));
  });
}

/** What was taken over from Query Results, and what was not */
export const MigrationQueryNotice = ({ selection, root }: MigrationQueryNoticeProps) => {
  const { roots, notCarriedOver, includesDeleted } = selection;
  const selected = useMemo(() => (root ? describeSelected(selection, root) : null), [selection, root]);
  const hasChildren = !!root?.children.some(({ id }) => roots[0]?.children.some((child) => child.id === id));
  return (
    <div data-testid="migration-query-notice">
      {selected && (
        <ScopedNotification theme={selected.isUsed ? 'info' : 'warning'} className="slds-m-top_small">
          {selected.text}
          {selected.isUsed && ' All fields are read, not only the ones in the query.'}
          {selected.isUsed &&
            hasChildren &&
            (hasQueryFilters(root as ScopeNode, roots[0])
              ? ' Child records are read again with the filters of the subqueries.'
              : ' Child records are read again with the filters below, which differ from the query.')}
          {selected.isUsed && includesDeleted && ' Deleted records, including deleted child records, are not copied.'}
        </ScopedNotification>
      )}
      {notCarriedOver.length > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_x-small">
          <p>{roots.length ? 'Not included from the query:' : 'The selected records cannot be migrated:'}</p>
          <ul className="slds-list_dotted">
            {notCarriedOver.map(({ name, reason }) => (
              <li key={name}>
                {name}: {reason}
              </li>
            ))}
          </ul>
        </ScopedNotification>
      )}
    </div>
  );
};
