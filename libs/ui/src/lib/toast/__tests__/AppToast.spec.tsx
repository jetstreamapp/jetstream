import { axeScan } from '@jetstream/test-utils';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppToast, fireToast } from '../AppToast';

const DEFAULT_DURATION = 5000;

function setup() {
  const result = render(<AppToast />);
  return { ...result, container: screen.getByTestId('toast-notify-container') };
}

/** Non-error string toasts render their text as a heading, which the announcer never does */
function queryToast(message: string) {
  return screen.queryByRole('heading', { name: message });
}

/** The one persistent polite region non-error toasts are announced through */
function getAnnouncer() {
  const announcer = document.querySelector<HTMLElement>('span.slds-assistive-text[role="status"]');
  if (!announcer) {
    throw new Error('Announcer region is not mounted');
  }
  return announcer;
}

function fire(message: React.ReactNode, type: 'info' | 'success' | 'warning' | 'error' = 'info', duration?: number) {
  act(() => fireToast({ type, message, duration }));
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms));
}

describe('AppToast', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should have no axe violations', async () => {
    const { baseElement } = setup();
    // kept open so the scan is not racing the dismiss timer
    fire('Saved', 'success', 0);
    fire('Something went wrong', 'error');

    const results = await axeScan(baseElement);

    expect(results.violations).toEqual([]);
  });

  it('shows every toast fired before the next render', () => {
    setup();

    act(() => {
      fireToast({ type: 'error', message: 'Could not save' });
      fireToast({ type: 'success', message: 'Refreshed' });
    });

    expect(screen.getByRole('alert').textContent).toContain('Could not save');
    expect(queryToast('Refreshed')).toBeTruthy();
  });

  it('auto-dismisses a non-error toast after its duration', () => {
    vi.useFakeTimers();
    setup();

    fire('Saved', 'success');
    expect(queryToast('Saved')).toBeTruthy();

    advance(DEFAULT_DURATION - 1);
    expect(queryToast('Saved')).toBeTruthy();

    advance(1);
    expect(queryToast('Saved')).toBeNull();
  });

  it('does not auto-dismiss a toast that arrives while the pointer is over the toasts, until the pointer leaves', () => {
    vi.useFakeTimers();
    const { container } = setup();
    fire('First');
    // AppToast re-checks `:hover` when its toasts change, and jsdom has no real pointer, so mirror the simulated one
    let isPointerOver = false;
    const originalMatches = container.matches.bind(container);
    vi.spyOn(container, 'matches').mockImplementation((selector) => (selector === ':hover' ? isPointerOver : originalMatches(selector)));
    isPointerOver = true;
    fireEvent.mouseEnter(container);

    fire('Second');
    // well past the duration: neither the paused toast nor the one that arrived during the pause may dismiss
    advance(DEFAULT_DURATION * 3);
    expect(queryToast('First')).toBeTruthy();
    expect(queryToast('Second')).toBeTruthy();

    isPointerOver = false;
    fireEvent.mouseLeave(container);
    advance(DEFAULT_DURATION - 1);
    expect(queryToast('First')).toBeTruthy();
    expect(queryToast('Second')).toBeTruthy();

    advance(1);
    expect(queryToast('First')).toBeNull();
    expect(queryToast('Second')).toBeNull();
  });

  it('renders an error toast as an alert that stays until dismissed', () => {
    vi.useFakeTimers();
    setup();

    fire('Something went wrong', 'error');

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Something went wrong');
    expect(alert.getAttribute('aria-live')).toBe('assertive');

    advance(DEFAULT_DURATION * 10);
    expect(screen.getByRole('alert')).toBeTruthy();
    // errors are announced on insertion by the alert itself, so they are not mirrored to the announcer
    advance(100);
    expect(getAnnouncer().textContent).toBe('');

    fireEvent.click(screen.getByTitle('Close'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a repeating error once while it is still on screen, and again after it was closed', () => {
    vi.useFakeTimers();
    setup();

    fire('Could not connect to Salesforce', 'error');
    fire('Could not connect to Salesforce', 'error');
    fire('Could not connect to Salesforce', 'error');
    expect(screen.getAllByRole('alert')).toHaveLength(1);

    fireEvent.click(screen.getByTitle('Close'));
    fire('Could not connect to Salesforce', 'error');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  // Errors stay until dismissed, so showing the OLDEST three let a few unread errors hide everything after them
  it('shows the newest three toasts, so persistent errors never hide a later toast', () => {
    vi.useFakeTimers();
    setup();

    fire('First error', 'error');
    fire('Second error', 'error');
    fire('Third error', 'error');
    fire('Saved', 'success');

    expect(queryToast('Saved')).toBeTruthy();
    expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
      expect.stringContaining('Second error'),
      expect.stringContaining('Third error'),
    ]);

    // The error it displaced comes back once there is room again
    advance(DEFAULT_DURATION);
    expect(queryToast('Saved')).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(3);
  });

  it('keeps the toast holding keyboard focus mounted when newer toasts would push it out', () => {
    vi.useFakeTimers();
    setup();

    fire('First error', 'error');
    fire('Second error', 'error');
    fire('Third error', 'error');
    const oldestCloseButton = screen.getAllByTitle('Close')[0];
    act(() => oldestCloseButton.focus());

    fire('Fourth error', 'error');

    expect(document.activeElement).toBe(oldestCloseButton);
    expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
      expect.stringContaining('First error'),
      expect.stringContaining('Third error'),
      expect.stringContaining('Fourth error'),
    ]);
  });

  it('keeps auto-dismiss paused while focus stays on a toast after the pointer leaves, and vice versa', () => {
    vi.useFakeTimers();
    const { container } = setup();

    fire('Saved', 'success');
    fireEvent.mouseEnter(container);
    act(() => screen.getByTitle('Close').focus());
    fireEvent.mouseLeave(container);
    advance(DEFAULT_DURATION);
    expect(queryToast('Saved')).toBeTruthy();

    fireEvent.mouseEnter(container);
    act(() => screen.getByTitle('Close').blur());
    advance(DEFAULT_DURATION);
    expect(queryToast('Saved')).toBeTruthy();

    fireEvent.mouseLeave(container);
    advance(DEFAULT_DURATION);
    expect(queryToast('Saved')).toBeNull();
  });

  // A removed element fires no blur, so the pause started by focusing a toast's Close button never ended
  it('resumes auto-dismiss after a toast is closed from its own focused Close button', () => {
    vi.useFakeTimers();
    setup();

    fire('Something went wrong', 'error');
    const closeButton = screen.getByTitle('Close');
    act(() => closeButton.focus());
    fireEvent.click(closeButton);
    expect(screen.queryByRole('alert')).toBeNull();

    fire('Saved', 'success');
    advance(DEFAULT_DURATION);
    expect(queryToast('Saved')).toBeNull();
  });

  it('gives a non-error toast with a JSX message its own status region, since it cannot go through the announcer', () => {
    vi.useFakeTimers();
    setup();

    fire(
      <span>
        Loaded <strong>42</strong> records
      </span>,
    );

    const toast = screen.getByText('42').closest('[role="status"]');
    expect(toast).toBeTruthy();
    expect(toast?.getAttribute('aria-live')).toBe('polite');
    expect(toast).not.toBe(getAnnouncer());
    advance(100);
    expect(getAnnouncer().textContent).toBe('');
  });

  it('announces a plain-string non-error toast through the shared announcer instead of a live region on the toast', () => {
    vi.useFakeTimers();
    setup();

    fire('Saved', 'success');

    const toastBox = queryToast('Saved')?.closest('.slds-notify');
    expect(toastBox).toBeTruthy();
    expect(toastBox?.hasAttribute('role')).toBe(false);
    // clear-then-set: the text lands in the region a beat after the toast so repeated messages re-announce
    expect(getAnnouncer().textContent).toBe('');
    advance(100);
    expect(getAnnouncer().textContent).toBe('Saved');
  });
});
