import { css } from '@emotion/react';
import { formatNumber } from '@jetstream/shared/ui-utils';
import type { PermissionSetNoProfileRecord, PermissionSetRecord, PermissionSetWithProfileRecord, SalesforceOrgUi } from '@jetstream/types';
import { ColumnWithFilter, DataTable, ProfileOrPermSetPopover, setColumnFromType } from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent, useMemo } from 'react';
import { getParentTypeLabel } from './utils/permission-comparison-export';
import {
  PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS,
  PermissionComparisonParentType,
  PermissionDifferenceCategory,
  PermissionSetMatch,
} from './utils/permission-comparison-types';
import { getComparedParentLabel } from './utils/permission-row-labels';
import { PermissionSetDifferenceSummary } from './utils/review-permission-changes';

const CATEGORY_COLUMN_WIDTHS: Record<PermissionDifferenceCategory, number> = { object: 100, field: 100, tab: 100, setup: 230, system: 170 };

/** Flat so every column can be sorted and filtered */
interface SummaryTableRow extends Record<PermissionDifferenceCategory, number> {
  key: string;
  match: PermissionSetMatch;
  label: string;
  name: string;
  typeLabel: string;
  total: number;
  grant: number;
  revoke: number;
  mixed: number;
  blocked: number;
}

function getSummaryRowKey({ key }: SummaryTableRow): string {
  return key;
}

function getNumberColumn(key: keyof SummaryTableRow, name: string, width = 110): ColumnWithFilter<SummaryTableRow> {
  return {
    ...setColumnFromType(key, 'number'),
    name,
    key,
    width,
    renderCell: ({ row }) => {
      const count = row[key] as number;
      return <span className={count ? undefined : 'slds-text-color_weak'}>{formatNumber(count)}</span>;
    },
  };
}

export interface PermissionComparisonSummaryTableProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  summaries: PermissionSetDifferenceSummary[];
  categories: PermissionDifferenceCategory[];
  quickFilter: string | null;
  onReview: (matchKey: string) => void;
}

/** One row per compared profile and permission set, including the ones that are the same in both orgs */
export const PermissionComparisonSummaryTable: FunctionComponent<PermissionComparisonSummaryTableProps> = ({
  sourceOrg,
  targetOrg,
  summaries,
  categories,
  quickFilter,
  onReview,
}) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);

  const rows = useMemo(
    () =>
      summaries.map(({ match, countByCategory, total, grant, revoke, mixed, blocked }): SummaryTableRow => ({
        ...countByCategory,
        key: match.key,
        match,
        label: getComparedParentLabel({
          parentLabel: match.label,
          targetParentLabel: (match.type === 'Profile' ? match.target.Profile?.Name : match.target.Label) || match.label,
        }),
        name: match.name,
        typeLabel: getParentTypeLabel({ parentType: match.type }),
        total,
        grant,
        revoke,
        mixed,
        blocked,
      })),
    [summaries],
  );

  const columns = useMemo((): ColumnWithFilter<SummaryTableRow>[] => {
    const renderDetails = (org: SalesforceOrgUi, type: PermissionComparisonParentType, record: PermissionSetRecord, orgRole: string) => (
      <ProfileOrPermSetPopover
        org={org}
        serverUrl={serverUrl}
        skipFrontDoorAuth={skipFrontDoorAuth}
        recordId={record.Id}
        recordType={type}
        meta={record as PermissionSetWithProfileRecord | PermissionSetNoProfileRecord}
        displayValue={orgRole}
        buttonTitle={`View details from ${org.label}`}
      />
    );
    return [
      {
        ...setColumnFromType('label', 'text'),
        name: 'Profile / Permission Set',
        key: 'label',
        width: 280,
        renderCell: ({ row }) =>
          row.total > 0 ? (
            <button
              type="button"
              className="slds-button slds-button_reset slds-text-link slds-truncate"
              title={`Review the differences of ${row.label}`}
              onClick={() => onReview(row.key)}
            >
              {row.label}
            </button>
          ) : (
            <span className="slds-truncate" title={row.label}>
              {row.label}
            </span>
          ),
      },
      { ...setColumnFromType('typeLabel', 'text'), name: 'Type', key: 'typeLabel', width: 130 },
      { ...setColumnFromType('name', 'text'), name: 'API Name', key: 'name', width: 200 },
      getNumberColumn('total', 'Differences', 120),
      getNumberColumn('grant', 'Only Grant', 110),
      getNumberColumn('revoke', 'Only Revoke', 120),
      getNumberColumn('mixed', 'Grant and Revoke', 150),
      getNumberColumn('blocked', 'Cannot Apply', 130),
      ...categories.map((category) =>
        getNumberColumn(category, PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS[category], CATEGORY_COLUMN_WIDTHS[category]),
      ),
      {
        name: 'Details',
        key: 'details',
        width: 160,
        sortable: false,
        renderCell: ({ row: { match } }) => (
          <div
            css={css`
              display: flex;
              gap: 0.75rem;
            `}
          >
            {renderDetails(sourceOrg, match.type, match.source, 'Source')}
            {renderDetails(targetOrg, match.type, match.target, 'Target')}
          </div>
        ),
      },
    ];
  }, [categories, onReview, serverUrl, skipFrontDoorAuth, sourceOrg, targetOrg]);

  return (
    <DataTable
      aria-label="Differences by profile and permission set"
      columns={columns}
      data={rows}
      getRowKey={getSummaryRowKey}
      includeQuickFilter
      quickFilterText={quickFilter}
    />
  );
};
