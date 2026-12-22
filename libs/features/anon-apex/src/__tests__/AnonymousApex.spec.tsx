import { anonymousApex } from '@jetstream/shared/data';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AnonymousApex } from '../AnonymousApex';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

vi.mock('@jetstream/shared/data', () => ({ anonymousApex: vi.fn(), getLocalStore: vi.fn() }));
vi.mock('@jetstream/connected-ui', () => ({ useSetTraceFlag: vi.fn() }));
vi.mock('@jetstream/feature/apex-log-analyzer', () => ({ ApexLogInspector: () => null }));
vi.mock('../AnonymousApexHistory', () => ({ default: () => null }));
vi.mock('../apex.state', async () => {
  const { atom } = await import('jotai');
  return {
    apexHistoryState: atom({}),
    loadAnonymousApexDraft: vi.fn().mockResolvedValue(null),
    saveAnonymousApexDraft: vi.fn(),
    cleanUpHistoryState: vi.fn().mockResolvedValue(null),
    initNewApexHistoryItem: vi.fn().mockResolvedValue({}),
  };
});
vi.mock('@jetstream/ui-core', () => ({
  MonacoEditor: ({ label, value, onChange }: { label: string; value: string; onChange?: (value: string) => void }) => (
    <textarea aria-label={label} value={value} onChange={(event) => onChange?.(event.target.value)} />
  ),
}));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    fromAppState: {},
    applicationCookieState: atom({ serverUrl: '' }),
    selectSkipFrontdoorAuth: atom(false),
    selectedOrgState: atom({ uniqueId: 'org-a' }),
  };
});

describe('AnonymousApex', () => {
  it('executes once when Submit is clicked again before the first execution finishes', async () => {
    let finishExecution: (value: Awaited<ReturnType<typeof anonymousApex>>) => void = () => undefined;
    vi.mocked(anonymousApex).mockImplementation(() => new Promise((resolve) => (finishExecution = resolve)));
    render(<AnonymousApex />);
    fireEvent.change(screen.getByLabelText('Anonymous Apex code'), { target: { value: 'insert new Account();' } });
    const submitButton = screen.getByRole('button', { name: 'Submit' });

    act(() => {
      submitButton.click();
      submitButton.click();
    });
    fireEvent.click(submitButton);
    expect(anonymousApex).toHaveBeenCalledTimes(1);
    expect(submitButton.getAttribute('aria-disabled')).toBe('true');

    await act(async () => finishExecution({ result: { success: true }, debugLog: '' } as Awaited<ReturnType<typeof anonymousApex>>));
    fireEvent.click(submitButton);
    expect(anonymousApex).toHaveBeenCalledTimes(2);
  });
});
