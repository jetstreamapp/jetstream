import { RouteErrorFallback } from '@jetstream/ui-core';
import { createBrowserRouter } from 'react-router';
import App from './app';
import { CONFIG } from './core/config';

/**
 * A single catch-all route hosts the app's existing `<Routes>` as descendant routes - the data router exists so
 * `NavigationBlocker` can use `useBlocker`, not to define routes here.
 *
 * Created at module scope, not inside the `<Login>` render prop in main.tsx: that can re-run, and a router created
 * there would be recreated, losing its history and the blocker.
 */
export const router = createBrowserRouter([{ path: '*', element: <App />, errorElement: <RouteErrorFallback /> }], {
  basename: CONFIG.baseName,
});
