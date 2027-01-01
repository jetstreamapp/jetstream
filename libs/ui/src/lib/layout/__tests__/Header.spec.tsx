import { axeScan } from '@jetstream/test-utils';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Popover } from '../../popover/Popover';
import { computeCollapsedActionIds, Header, HeaderAction } from '../Header';

// Popover pulls in the ui barrel, which loads @jetstream/ui/app-state and fetches the user profile at init
vi.mock('@jetstream/ui/app-state', () => ({
  fromAppState: {},
}));

describe('computeCollapsedActionIds', () => {
  const actions = [
    { id: 'pinned', width: 40 },
    { id: 'second', width: 40, collapseOrder: 2 },
    { id: 'first', width: 40, collapseOrder: 1 },
  ];

  it('collapses nothing while everything fits', () => {
    expect(computeCollapsedActionIds(actions, 40, 40, 160)).toEqual(new Set());
  });

  it('collapses in collapseOrder and reserves room for the "More" trigger', () => {
    // 160 needed, 159 available: one action has to go, but "More" then needs room too, so the net saving is 0
    expect(computeCollapsedActionIds(actions, 40, 40, 159)).toEqual(new Set(['first', 'second']));
    expect(computeCollapsedActionIds(actions, 40, 20, 159)).toEqual(new Set(['first']));
  });

  it('never collapses actions without a collapseOrder', () => {
    expect(computeCollapsedActionIds(actions, 40, 40, 0)).toEqual(new Set(['first', 'second']));
  });
});

describe('Header actions', () => {
  let containerWidth = 1000;
  let resizeCallbacks: (() => void)[] = [];

  /** Re-measures the header at a new width, like a window resize or zoom */
  function resizeTo(width: number) {
    containerWidth = width;
    act(() => resizeCallbacks.forEach((callback) => callback()));
  }

  beforeEach(() => {
    resizeCallbacks = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resizeCallbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 40 } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => containerWidth);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderHeader(onQuickQueryClick = vi.fn(), extraActions: HeaderAction[] = []) {
    const actions: HeaderAction[] = [
      ...extraActions,
      {
        id: 'quick-query',
        content: (
          <button type="button" onClick={onQuickQueryClick}>
            Quick Query trigger
          </button>
        ),
        overflow: { label: 'Quick Query', icon: { type: 'utility', icon: 'search' }, collapseOrder: 1 },
      },
      { id: 'jobs', content: <button type="button">Jobs</button> },
    ];
    return render(
      <Header
        userProfile={null}
        logo="logo.png"
        logoIcon="icon.png"
        actions={actions}
        userMenuItems={[]}
        onUserMenuItemSelected={vi.fn()}
      />,
    );
  }

  it('shows every action inline when there is room', () => {
    containerWidth = 1000;
    renderHeader();
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Quick Query trigger' })).toBeTruthy();
  });

  it('moves collapsible actions into "More" and opens them from there', async () => {
    containerWidth = 100;
    const onQuickQueryClick = vi.fn();
    const { container } = renderHeader(onQuickQueryClick);

    // Still mounted, so keyboard shortcuts keep working, but hidden from view and from assistive tech
    expect(screen.getByText('Quick Query trigger')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Quick Query trigger' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Jobs' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect((await axeScan(container)).violations).toEqual([]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Quick Query' }));

    expect(onQuickQueryClick).toHaveBeenCalledTimes(1);
  });

  it('leaves actions that render nothing out of "More"', () => {
    containerWidth = 100;
    renderHeader(vi.fn(), [
      { id: 'hidden', content: null, overflow: { label: 'Hidden action', icon: { type: 'utility', icon: 'search' }, collapseOrder: 0 } },
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));

    expect(screen.getByRole('menuitem', { name: 'Quick Query' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Hidden action' })).toBeNull();
  });

  it('returns focus to "More" when a collapsed popover closes', async () => {
    containerWidth = 100;
    renderHeader(vi.fn(), [
      {
        id: 'popover',
        content: <Popover content={<span>Popover body</span>}>Popover trigger</Popover>,
        overflow: { label: 'Popover action', icon: { type: 'utility', icon: 'search' }, collapseOrder: 0 },
      },
    ]);

    const moreButton = screen.getByRole('button', { name: 'More actions' });
    moreButton.focus();
    fireEvent.click(moreButton);
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Popover action' }));
    });
    await waitFor(() => expect(screen.getByText('Popover body')).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByTitle('Close dialog'));
    });

    await waitFor(() => expect(screen.queryByText('Popover body')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions' })));
  });

  it('moves focus to "More" when the focused action collapses', () => {
    containerWidth = 1000;
    renderHeader();
    screen.getByRole('button', { name: 'Quick Query trigger' }).focus();

    resizeTo(100);

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions' }));
  });

  it('moves focus to the restored action when "More" goes away while focused', () => {
    containerWidth = 100;
    renderHeader();
    screen.getByRole('button', { name: 'More actions' }).focus();

    resizeTo(1000);

    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Quick Query trigger' }));
  });

  it('leaves focus alone when the focused action stays inline', () => {
    containerWidth = 1000;
    renderHeader();
    const jobsButton = screen.getByRole('button', { name: 'Jobs' });
    jobsButton.focus();

    resizeTo(100);

    expect(document.activeElement).toBe(jobsButton);
  });
});
