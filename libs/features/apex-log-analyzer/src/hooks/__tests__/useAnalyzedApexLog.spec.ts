import { renderHook, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { useAnalyzedApexLog } from '../useAnalyzedApexLog';

function readFixture(name: string) {
  return readFileSync(join(import.meta.dirname, '../../worker/__tests__/fixtures', name), 'utf8');
}

describe('useAnalyzedApexLog', () => {
  it('does not reuse an analysis when the same id is paired with different text', async () => {
    const previousLog = readFixture('fatal-exception.log.txt');
    const selectedLog = readFixture('standard-apex-dml.log.txt');

    // A viewer can switch to a new log id before that log's text has loaded
    const { result, rerender } = renderHook(
      (props: { logText: string; cacheKey: string }) => useAnalyzedApexLog({ ...props, enabled: true }),
      {
        initialProps: { logText: previousLog, cacheKey: 'selected-log-id' },
      },
    );
    await waitFor(() => expect(result.current.status).toBe('success'));
    expect(result.current.analysis?.summary.hasFatalError).toBe(true);

    rerender({ logText: selectedLog, cacheKey: 'selected-log-id' });
    await waitFor(() => expect(result.current.analysis?.summary.hasFatalError).toBe(false));
    expect(result.current.analysis?.userDebugEntries).toHaveLength(3);
  });
});
