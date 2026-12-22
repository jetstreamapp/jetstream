import { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FetchErrorPayload, FetchSuccessPayload, FlowViewRecord, TableRowItem, TableRowItemChild } from '../automation-control-types';
import { useAutomationControlData } from '../useAutomationControlData';

const mocks = vi.hoisted(() => ({ fetchAutomationData: vi.fn(), getProcessBuildersMetadata: vi.fn() }));

vi.mock('../automation-control-data-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../automation-control-data-utils')>()),
  fetchAutomationData: mocks.fetchAutomationData,
  getProcessBuildersMetadata: mocks.getProcessBuildersMetadata,
}));

const selectedOrg = { uniqueId: 'org-1' } as SalesforceOrgUi;
const selectedSObjects = ['Account'];
const selectedAutomationTypes = ['FlowProcessBuilder' as const];

function buildFlow(name: string, activeVersion: number): FlowViewRecord {
  return {
    DurableId: name,
    ApiName: name,
    Label: name,
    ActiveVersionId: `${name}-${activeVersion}`,
    LatestVersionId: `${name}-3`,
    Versions: { records: [3, 2, 1].map((VersionNumber) => ({ DurableId: `${name}-${VersionNumber}`, VersionNumber, Label: name })) },
  } as unknown as FlowViewRecord;
}

describe('useAutomationControlData', () => {
  let fetches: Subject<FetchSuccessPayload | FetchErrorPayload>[];

  beforeEach(() => {
    fetches = [];
    mocks.fetchAutomationData.mockReset().mockImplementation(() => {
      const fetch = new Subject<FetchSuccessPayload | FetchErrorPayload>();
      fetches.push(fetch);
      return fetch;
    });
    mocks.getProcessBuildersMetadata.mockReset();
  });

  async function renderLoaded(flow: FlowViewRecord) {
    const hook = renderHook(() =>
      useAutomationControlData({ selectedOrg, defaultApiVersion: 'v60.0', selectedSObjects, selectedAutomationTypes }),
    );
    if (fetches.length === 0) {
      await act(async () => hook.result.current.fetchData());
    }
    await finishFetch(flow);
    return hook;
  }

  async function finishFetch(flow: FlowViewRecord) {
    await act(async () => {
      fetches[fetches.length - 1].next({ type: 'FlowProcessBuilder', records: [flow] });
      fetches[fetches.length - 1].complete();
    });
  }

  it('keeps the version that was turned on when inactive versions are also set to inactive', async () => {
    const { result } = await renderLoaded(buildFlow('Flow', 2));
    const getVersions = () => result.current.rows.filter((row) => row.path.length === 3) as TableRowItemChild[];
    const [version3, version2, version1] = getVersions();

    act(() => {
      result.current.updateIsActiveFlag(version3, true);
      result.current.updateIsActiveFlag(version2, false);
      result.current.updateIsActiveFlag(version1, false);
    });

    expect(getVersions().map(({ isActive }) => isActive)).toEqual([true, false, false]);
    const flowRow = result.current.rows.find((row) => row.path.length === 2) as TableRowItem;
    expect(flowRow.isActive).toBe(true);
    expect(flowRow.activeVersionNumber).toBe(3);

    // turning off the active version still turns off the flow
    act(() => result.current.updateIsActiveFlag(getVersions()[0], false));
    expect((result.current.rows.find((row) => row.path.length === 2) as TableRowItem).isActive).toBe(false);
  });

  it('ignores a process builder refresh that finishes after a newer full load started', async () => {
    const { result } = await renderLoaded(buildFlow('Original', 1));
    let finishRefresh: (records: FlowViewRecord[]) => void = () => undefined;
    mocks.getProcessBuildersMetadata.mockReturnValue(new Promise((resolve) => (finishRefresh = resolve)));

    act(() => {
      result.current.refreshProcessBuilders();
    });
    await act(async () => result.current.fetchData());
    await act(async () => finishRefresh([buildFlow('Stale', 1)]));

    expect(result.current.loading).toBe(true);
    expect(result.current.rows.filter((row) => row.path.length === 2)).toHaveLength(0);

    await finishFetch(buildFlow('Current', 1));
    expect(result.current.loading).toBe(false);
    expect(result.current.rows.filter((row) => row.path.length === 2).map(({ label }) => label)).toEqual(['Current']);
  });
});
