import { RouteErrorFallback } from '@jetstream/ui-core';
import { createBrowserRouter } from 'react-router';
import App from './app';
import { CONFIG } from './components/core/config';

/**
 * A single catch-all route hosts the app's existing `<Routes>` as descendant routes - the data router exists so
 * `NavigationBlocker` can use `useBlocker`, not to define routes here.
 */
export const router = createBrowserRouter([{ path: '*', element: <App />, errorElement: <RouteErrorFallback /> }], {
  basename: CONFIG.baseName,
});
