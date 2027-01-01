import { formatNumber } from '@jetstream/shared/ui-utils';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import { isSuccessfulOutcome, PermissionApplyOutcome, PermissionApplyReport } from './permission-comparison-types';

export interface PermissionApplyReportSummary {
  counts: Record<PermissionApplyOutcome, number>;
  title: string;
  message: string;
  theme: 'success' | 'warning' | 'error';
}

function getTitle({ fatalError }: PermissionApplyReport, counts: PermissionApplyReportSummary['counts'], problemCount: number): string {
  if (fatalError) {
    return 'Applying Changes Stopped Unexpectedly';
  }
  if (!problemCount) {
    return counts.applied ? 'Changes Applied' : 'Nothing to Change';
  }
  if (counts.applied || counts.unchanged) {
    return 'Some Changes Not Applied';
  }
  return counts.unknown ? 'Changes Could Not Be Confirmed' : 'No Changes Applied';
}

/** Words the result of one apply, the same way wherever it is shown. Rows that already matched are not claimed as applied. */
export function getApplyReportSummary(report: PermissionApplyReport, targetLabel: string): PermissionApplyReportSummary {
  const counts: PermissionApplyReportSummary['counts'] = { applied: 0, unchanged: 0, conflict: 0, failed: 0, skipped: 0, unknown: 0 };
  let problemCount = 0;
  report.results.forEach(({ outcome }) => {
    counts[outcome]++;
    problemCount += isSuccessfulOutcome(outcome) ? 0 : 1;
  });
  const title = getTitle(report, counts, problemCount);

  if (report.fatalError) {
    return {
      counts,
      title,
      message: `Applying changes to ${targetLabel} stopped unexpectedly, and some changes may have been made. ${report.fatalError}`,
      theme: 'error',
    };
  }

  const total = report.rows.length;
  const isUnverified = report.verification === 'failed';
  const message = [
    `${formatNumber(counts.applied)} of ${formatNumber(total)} ${pluralizeFromNumber('change', total)} applied to ${targetLabel}.`,
    isUnverified ? 'This is based on how Salesforce responded, because the target could not be read again afterwards.' : null,
    counts.unchanged ? `${formatNumber(counts.unchanged)} already matched.` : null,
    counts.conflict ? `${formatNumber(counts.conflict)} skipped because the target changed since the comparison.` : null,
    counts.failed ? `${formatNumber(counts.failed)} failed.` : null,
    counts.unknown ? `${formatNumber(counts.unknown)} could not be confirmed.` : null,
    counts.skipped ? `${formatNumber(counts.skipped)} not sent because you stopped.` : null,
  ]
    .filter(Boolean)
    .join(' ');

  let theme: PermissionApplyReportSummary['theme'] = 'success';
  if (problemCount || isUnverified) {
    const hasNothingButProblems = !counts.applied && !counts.unchanged && !counts.skipped;
    theme = hasNothingButProblems ? 'error' : 'warning';
  }
  return { counts, title, message, theme };
}
