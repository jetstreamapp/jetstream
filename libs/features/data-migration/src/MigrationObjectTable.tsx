import type { HistoryGap, ObjectSettings, PlanProblem } from '@jetstream/data-migration-engine';
import { getOutdatedMasks } from '@jetstream/data-migration-engine';
import { Icon } from '@jetstream/ui';
import { useEffect, useId, useMemo, useRef } from 'react';
import { describeFieldSummary } from './migration-field-choice';
import {
  describeAction,
  describeMatchRule,
  getObjectExceptions,
  getOpenLookups,
  type LookupUse,
  type ObjectException,
} from './migration-object-row';
import { sumCounts } from './migration-ui-utils';
import { MigrationObjectSettings } from './MigrationObjectSettings';
import type { MigrationRunHandle } from './useMigrationRun';

const COLUMN_COUNT = 5;
const BADGE_THEMES: Record<ObjectException['severity'], string> = {
  error: 'slds-theme_error',
  warning: 'slds-theme_warning',
  info: '',
};

interface SharedRowProps {
  migration: MigrationRunHandle;
  disabled: boolean;
  /** Records were written, so what is stored stays as it is */
  hasStartedWriting: boolean;
  onToggle: (sobject: string) => void;
  onChange: (sobject: string, settings: Partial<ObjectSettings>) => void;
  onOpenLookups: (sobject: string) => void;
}

interface MigrationObjectTableProps extends SharedRowProps {
  expandedObjects: Set<string>;
  /** The object the user asked to be brought to. Each request is a new object, so asking again works. */
  focusRequest: { sobject: string } | null;
  historyGaps: HistoryGap[];
  /** Of the plan and of what is stored */
  problems: PlanProblem[];
  /** Object -> what to say about its match fields, for the ones that are not unique */
  notUnique: Record<string, string>;
  lookupUses: LookupUse[];
}

interface MigrationObjectRowProps extends SharedRowProps {
  sobject: string;
  isExpanded: boolean;
  focusRequest: object | null;
  historyGap: HistoryGap | undefined;
  problems: PlanProblem[];
  notUniqueMessage: string | null;
  lookupUses: LookupUse[];
}

const MigrationObjectRow = ({
  migration,
  sobject,
  isExpanded,
  focusRequest,
  historyGap,
  problems,
  notUniqueMessage,
  lookupUses,
  disabled,
  hasStartedWriting,
  onToggle,
  onChange,
  onOpenLookups,
}: MigrationObjectRowProps) => {
  const { controller, run, records } = migration;
  const rowRef = useRef<HTMLTableRowElement>(null);
  const settingsRef = useRef<HTMLDivElement>(null);
  const settingsId = useId();
  const objectPlan = controller?.plan.objects[sobject];
  const recipe = controller?.recipe;
  const openLookups = useMemo(
    () => (recipe && objectPlan ? getOpenLookups(recipe, objectPlan, lookupUses) : []),
    [recipe, objectPlan, lookupUses],
  );

  useEffect(() => {
    if (focusRequest) {
      // The row is what is scrolled to, so the name of the object stays in view above its settings
      rowRef.current?.scrollIntoView({ block: 'start' });
      settingsRef.current?.focus({ preventScroll: true });
    }
  }, [focusRequest]);

  if (!controller || !objectPlan) {
    return null;
  }
  const { label, settings } = objectPlan;
  const { rule, ambiguous } = describeMatchRule(settings);
  const exceptions = getObjectExceptions({
    objectPlan,
    problems,
    counts: records[sobject],
    historyGap,
    openLookups,
    outdatedMasks: run && !hasStartedWriting ? getOutdatedMasks(objectPlan, run) : [],
    isMatchNotUnique: !!notUniqueMessage,
  });

  return (
    <>
      <tr ref={rowRef} data-testid={`migration-object-row-${sobject}`}>
        <th scope="row" className="slds-cell-wrap">
          <button
            className="slds-button slds-text-align_left"
            aria-expanded={isExpanded}
            aria-controls={isExpanded ? settingsId : undefined}
            onClick={() => onToggle(sobject)}
          >
            <Icon
              type="utility"
              icon={isExpanded ? 'chevrondown' : 'chevronright'}
              className="slds-button__icon slds-button__icon_left"
              omitContainer
            />
            {label}
          </button>
          <div className="slds-text-color_weak slds-text-body_small">{sobject}</div>
          <div className="slds-text-color_weak slds-text-body_small">{describeFieldSummary(objectPlan)}</div>
        </th>
        <td className="slds-text-align_right">{sumCounts(records[sobject]).toLocaleString()}</td>
        <td className="slds-cell-wrap">{describeAction(settings)}</td>
        <td className="slds-cell-wrap">
          {rule ?? <span className="slds-text-color_error">Not chosen</span>}
          {ambiguous && <div className="slds-text-color_weak slds-text-body_small">{ambiguous}</div>}
        </td>
        <td className="slds-cell-wrap">
          {exceptions.length ? (
            <ul>
              {exceptions.map(({ key, label: exceptionLabel, severity }) => (
                <li
                  key={key}
                  style={{ marginLeft: 0 }}
                  className={`slds-badge slds-m-right_xx-small slds-m-bottom_xxx-small ${BADGE_THEMES[severity]}`}
                >
                  {exceptionLabel}
                </li>
              ))}
            </ul>
          ) : (
            <span className="slds-text-color_weak">None</span>
          )}
        </td>
      </tr>
      {isExpanded && (
        <tr>
          <td id={settingsId} colSpan={COLUMN_COUNT} className="slds-cell-wrap slds-p-around_small slds-theme_default">
            <MigrationObjectSettings
              ref={settingsRef}
              migration={migration}
              sobject={sobject}
              disabled={disabled}
              hasStartedWriting={hasStartedWriting}
              historyGap={historyGap}
              problems={problems}
              notUniqueMessage={notUniqueMessage}
              openLookups={openLookups}
              onOpenLookups={onOpenLookups}
              onChange={onChange}
            />
          </td>
        </tr>
      )}
    </>
  );
};

/** One row for each object in the order it is written. A row opens to all the settings of its object. */
export const MigrationObjectTable = ({
  expandedObjects,
  focusRequest,
  historyGaps,
  problems,
  notUnique,
  lookupUses,
  migration,
  ...sharedProps
}: MigrationObjectTableProps) => {
  return (
    <table
      className="slds-table slds-table_bordered slds-table_cell-buffer slds-table_fixed-layout slds-no-row-hover"
      data-testid="migration-object-table"
    >
      <caption className="slds-assistive-text">Migrated objects in the order they are written</caption>
      <thead>
        <tr className="slds-line-height_reset">
          <th scope="col" style={{ width: '24%' }}>
            Object
          </th>
          <th scope="col" className="slds-text-align_right" style={{ width: '6rem' }}>
            Records
          </th>
          <th scope="col" style={{ width: '9rem' }}>
            Action
          </th>
          <th scope="col" style={{ width: '28%' }}>
            Match on
          </th>
          <th scope="col">Exceptions</th>
        </tr>
      </thead>
      <tbody>
        {migration.controller?.plan.order.map((sobject) => (
          <MigrationObjectRow
            key={sobject}
            {...sharedProps}
            migration={migration}
            sobject={sobject}
            isExpanded={expandedObjects.has(sobject)}
            focusRequest={focusRequest?.sobject === sobject ? focusRequest : null}
            historyGap={historyGaps.find((gap) => gap.sobject === sobject)}
            problems={problems.filter((problem) => problem.sobject === sobject)}
            notUniqueMessage={notUnique[sobject] ?? null}
            lookupUses={lookupUses}
          />
        ))}
      </tbody>
    </table>
  );
};
