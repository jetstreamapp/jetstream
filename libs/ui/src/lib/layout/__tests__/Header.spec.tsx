import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeCollapsedActionIds, Header, HeaderAction } from '../Header';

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

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 40 } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => containerWidth);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderHeader(onQuickQueryClick = vi.fn()) {
    const actions: HeaderAction[] = [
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

  it('moves collapsible actions into "More" and opens them from there', () => {
    containerWidth = 100;
    const onQuickQueryClick = vi.fn();
    renderHeader(onQuickQueryClick);

    // Still mounted, so keyboard shortcuts keep working, but hidden from view and from assistive tech
    expect(screen.getByText('Quick Query trigger')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Quick Query trigger' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Jobs' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Quick Query' }));

    expect(onQuickQueryClick).toHaveBeenCalledTimes(1);
  });
});
