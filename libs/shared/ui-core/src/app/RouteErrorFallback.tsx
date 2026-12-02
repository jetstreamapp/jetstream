import { FunctionComponent } from 'react';
import { useRouteError } from 'react-router';
import { ErrorBoundaryFallback } from './ErrorBoundaryFallback';

/**
 * `errorElement` for the app's data router, so an error thrown above the shell's own error boundary renders our
 * fallback instead of React Router's default "Unexpected Application Error!" page.
 */
export const RouteErrorFallback: FunctionComponent = () => {
  const error = useRouteError();
  return <ErrorBoundaryFallback error={error} resetErrorBoundary={() => window.location.reload()} />;
};

export default RouteErrorFallback;
