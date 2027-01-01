import { getApplyReportSummary } from '../apply-report-summary';
import type { PermissionApplyOutcome, PermissionApplyReport, PermissionDifference } from '../permission-comparison-types';

function getReport(outcomes: PermissionApplyOutcome[], overrides: Partial<PermissionApplyReport> = {}): PermissionApplyReport {
  const rows = outcomes.map((_, i) => ({ id: `${i}` }) as PermissionDifference);
  return {
    startedAt: new Date(0),
    finishedAt: new Date(1),
    rows,
    results: new Map(outcomes.map((outcome, i) => [`${i}`, { rowId: `${i}`, outcome }])),
    verification: 'verified',
    fatalError: null,
    ...overrides,
  };
}

describe('getApplyReportSummary', () => {
  it('does not claim changes that already matched as applied', () => {
    expect(getApplyReportSummary(getReport(['applied', 'unchanged']), 'UAT')).toMatchObject({
      title: 'Changes Applied',
      theme: 'success',
      message: '1 of 2 changes applied to UAT. 1 already matched.',
    });
  });

  it('counts every kind of problem on its own', () => {
    const { message, theme } = getApplyReportSummary(getReport(['applied', 'failed', 'conflict', 'skipped', 'unknown']), 'UAT');

    expect(theme).toBe('warning');
    expect(message).toContain('1 failed.');
    expect(message).toContain('1 skipped because the target changed since the comparison.');
    expect(message).toContain('1 not sent because you stopped.');
    expect(message).toContain('1 could not be confirmed.');
  });

  it('is not a plain success when the target could not be read afterwards', () => {
    const { message, theme } = getApplyReportSummary(getReport(['applied'], { verification: 'failed' }), 'UAT');

    expect(theme).toBe('warning');
    expect(message).toContain('could not be read again');
  });

  it('says that changes may have been made when the run ended unexpectedly', () => {
    const { message, theme } = getApplyReportSummary(getReport([], { fatalError: 'Boom' }), 'UAT');

    expect(theme).toBe('error');
    expect(message).toContain('some changes may have been made');
  });
});
