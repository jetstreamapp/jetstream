import { enableLogger } from '@jetstream/shared/client-logger';
import { AxiosAdapterConfig } from '@jetstream/shared/data';
import { AppToast, ConfirmationServiceProvider } from '@jetstream/ui';
import { AppLoading, RouteErrorFallback, ViewEditCloneRecordWrapper } from '@jetstream/ui-core';
import '@jetstream/ui-styles/main.css';
import '@salesforce-ux/design-system-2/dist/css/bundled/slds2.cosmos.css';
import { Provider, useAtomValue } from 'jotai';
import { ReactNode, Suspense, useState } from 'react';
import ModalContainer from 'react-modal-promise';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { environment } from '../environments/environment';
import { browserExtensionAxiosAdapter } from '../utils/extension-axios-adapter';
import { chromeStorageLoading, extensionStateStore } from '../utils/extension.store';
import '../utils/monaco-loader';
import AppInitializer from './AppInitializer';
import { ExtensionThemeApplier } from './ExtensionThemeApplier';

// DO NOT CHANGE ORDER OF IMPORTS
// Brand theming: must load AFTER slds2.cosmos.css so the :root brand-ramp override wins (equal specificity → last wins)
import '@jetstream/ui-styles/brand-theme.css';
// DO NOT CHANGE ORDER OF IMPORTS

if (!environment.production) {
  enableLogger(true);
}

AxiosAdapterConfig.adapter = browserExtensionAxiosAdapter;

function AppWrapperInner({ allowWithoutSalesforceOrg, children }: { allowWithoutSalesforceOrg?: boolean; children: ReactNode }) {
  const isLoading = useAtomValue(chromeStorageLoading);
  // Every page renders its static children exactly once, so capturing them when the router is created is fine
  const [router] = useState(() =>
    createMemoryRouter([
      {
        path: '*',
        element: (
          <AppInitializer allowWithoutSalesforceOrg={allowWithoutSalesforceOrg}>
            <ExtensionThemeApplier />
            <ModalContainer />
            <AppToast />
            <ViewEditCloneRecordWrapper />
            {children}
          </AppInitializer>
        ),
        errorElement: <RouteErrorFallback />,
      },
    ]),
  );

  if (isLoading) {
    return <AppLoading />;
  }
  return (
    <ConfirmationServiceProvider>
      <Suspense fallback={<AppLoading />}>
        <RouterProvider router={router} />
      </Suspense>
    </ConfirmationServiceProvider>
  );
}

export function AppWrapper({ allowWithoutSalesforceOrg, children }: { allowWithoutSalesforceOrg?: boolean; children: ReactNode }) {
  return (
    <Provider store={extensionStateStore}>
      <AppWrapperInner allowWithoutSalesforceOrg={allowWithoutSalesforceOrg}>{children}</AppWrapperInner>
    </Provider>
  );
}
