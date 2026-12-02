import { fromAppState } from '@jetstream/ui/app-state';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createMemoryRouter, Link, Location } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { NavigationBlocker } from '../NavigationBlocker';

function renderWithRouter({
  inProgress,
  onBlockedNavigation,
  initialEntries = ['/start'],
}: {
  inProgress: boolean;
  onBlockedNavigation?: (nextLocation: Location) => boolean;
  initialEntries?: string[];
}) {
  const store = createStore();
  store.set(fromAppState.actionInProgressCountState, inProgress ? 1 : 0);
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <>
            <NavigationBlocker onBlockedNavigation={onBlockedNavigation} />
            <Link to="/other">Go to other</Link>
            <Link to="/start?tab=2">Change search</Link>
          </>
        ),
      },
    ],
    { initialEntries, initialIndex: initialEntries.length - 1 },
  );
  render(
    <Provider store={store}>
      <RouterProvider router={router} />
    </Provider>,
  );
  return { router, store };
}

function queryDialog() {
  return screen.queryByText('Leave this page?');
}

describe('NavigationBlocker', () => {
  it('lets navigation through when no action is in progress', async () => {
    const { router } = renderWithRouter({ inProgress: false });
    await act(async () => {
      fireEvent.click(screen.getByText('Go to other'));
    });
    expect(router.state.location.pathname).toBe('/other');
    expect(queryDialog()).toBeNull();
  });

  it('blocks a link click while an action is in progress and stays on Stay', async () => {
    const { router } = renderWithRouter({ inProgress: true });
    await act(async () => {
      fireEvent.click(screen.getByText('Go to other'));
    });
    expect(queryDialog()).not.toBeNull();
    expect(router.state.location.pathname).toBe('/start');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    });
    expect(queryDialog()).toBeNull();
    expect(router.state.location.pathname).toBe('/start');
  });

  it('navigates on Leave', async () => {
    const { router } = renderWithRouter({ inProgress: true });
    await act(async () => {
      fireEvent.click(screen.getByText('Go to other'));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    });
    expect(router.state.location.pathname).toBe('/other');
    expect(queryDialog()).toBeNull();
  });

  it('blocks a POP navigation while an action is in progress', async () => {
    const { router } = renderWithRouter({ inProgress: true, initialEntries: ['/previous', '/start'] });
    await act(async () => {
      await router.navigate(-1);
    });
    expect(queryDialog()).not.toBeNull();
    expect(router.state.location.pathname).toBe('/start');
  });

  it('does not block a search-only change on the same pathname', async () => {
    const { router } = renderWithRouter({ inProgress: true });
    await act(async () => {
      fireEvent.click(screen.getByText('Change search'));
    });
    expect(queryDialog()).toBeNull();
    expect(router.state.location.search).toBe('?tab=2');
  });

  it('closes the dialog and stays put when the action finishes while prompting', async () => {
    const { router, store } = renderWithRouter({ inProgress: true });
    await act(async () => {
      fireEvent.click(screen.getByText('Go to other'));
    });
    expect(queryDialog()).not.toBeNull();

    await act(async () => {
      store.set(fromAppState.actionInProgressCountState, 0);
    });
    expect(queryDialog()).toBeNull();
    expect(router.state.location.pathname).toBe('/start');
    expect(router.state.blockers.size === 0 || [...router.state.blockers.values()].every(({ state }) => state === 'unblocked')).toBe(true);
  });

  it('skips the dialog when onBlockedNavigation handles the navigation', async () => {
    const onBlockedNavigation = vi.fn(() => true);
    const { router } = renderWithRouter({ inProgress: true, onBlockedNavigation });
    await act(async () => {
      fireEvent.click(screen.getByText('Go to other'));
    });
    expect(queryDialog()).toBeNull();
    expect(router.state.location.pathname).toBe('/start');
    expect(onBlockedNavigation).toHaveBeenCalledTimes(1);
    expect(onBlockedNavigation).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/other' }));
  });

  it('shows the dialog when onBlockedNavigation does not handle the navigation', async () => {
    const onBlockedNavigation = vi.fn(() => false);
    renderWithRouter({ inProgress: true, onBlockedNavigation });
    await act(async () => {
      fireEvent.click(screen.getByText('Go to other'));
    });
    expect(queryDialog()).not.toBeNull();
    expect(onBlockedNavigation).toHaveBeenCalledTimes(1);
  });
});
