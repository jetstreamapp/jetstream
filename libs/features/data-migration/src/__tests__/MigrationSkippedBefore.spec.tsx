import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MigrationSkippedBefore } from '../MigrationSkippedBefore';
import type { MigrationRunHandle } from '../useMigrationRun';

function renderNotice({ count = 2, phase = 'resolved', canWrite = true } = {}) {
  const controller = { countSkippedBefore: vi.fn(async () => count), askSkippedAgain: vi.fn(async () => count) };
  const runStage = vi.fn(async (_label: string, stage: (active: typeof controller) => Promise<unknown>) => {
    await stage(controller);
    return true;
  });
  const onAsked = vi.fn();
  const migration = { controller, runStage, revision: 1, busy: null, run: { phase } } as unknown as MigrationRunHandle;
  render(<MigrationSkippedBefore migration={migration} canWrite={canWrite} writeDeniedReason="No access" onAsked={onAsked} />);
  return { controller, onAsked };
}

describe('MigrationSkippedBefore', () => {
  it('says how many records were skipped without asking, and asks about them again', async () => {
    const { controller, onAsked } = renderNotice();
    expect((await screen.findByTestId('migration-skipped-before')).textContent).toContain(
      '2 records are skipped because you skipped them in an earlier migration.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose again' }));
    await waitFor(() => expect(onAsked).toHaveBeenCalled());
    expect(controller.askSkippedAgain).toHaveBeenCalled();
  });

  it('can not be used without access to write', async () => {
    renderNotice({ count: 1, canWrite: false });
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Choose again' });
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('No access');
  });

  it.each([{ count: 0 }, { phase: 'undoing' }])('is not shown for %o', async (options) => {
    const { controller } = renderNotice(options);
    await waitFor(() => expect(controller.countSkippedBefore).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByTestId('migration-skipped-before')).toBeNull();
  });
});
