// DO NOT CHANGE ORDER OF IMPORTS
// Must load first: installs the desktop axios adapter as a side effect
import './app/components/core/config';
// DO NOT CHANGE ORDER OF IMPORTS

import { applyThemeBeforeMount } from '@jetstream/ui-core';
import '@jetstream/ui-styles/main.css';
import '@salesforce-ux/design-system-2/dist/css/bundled/slds2.cosmos.css';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router/dom';
import { router } from './app/router';
import './main.css';

// DO NOT CHANGE ORDER OF IMPORTS
// Brand theming: must load AFTER slds2.cosmos.css so the :root brand-ramp override wins (equal specificity → last wins)
import '@jetstream/ui-styles/brand-theme.css';
// DO NOT CHANGE ORDER OF IMPORTS

// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
const container = document.getElementById('root')!;

applyThemeBeforeMount().finally(() => {
  createRoot(container).render(
    <div className="app">
      <RouterProvider router={router} />
    </div>,
  );
});
