/* eslint-disable no-restricted-globals */
import { AnonymousApex } from '@jetstream/feature/anon-apex';
import { ApexTestRunner } from '@jetstream/feature/apex-test-runner';
import { AutomationControl, AutomationControlEditor, AutomationControlSelection } from '@jetstream/feature/automation-control';
import { CreateFields, CreateFieldsSelection, CreateObjectAndFields } from '@jetstream/feature/create-object-and-fields';
import { DataAnalysis, DataAnalysisSelection, FieldUsageAnalysisView } from '@jetstream/feature/data-analysis';
import { DataHistory } from '@jetstream/feature/data-history';
import { DebugLogViewer } from '@jetstream/feature/debug-log-viewer';
import { DeployMetadata, DeployMetadataDeployment, DeployMetadataSelection } from '@jetstream/feature/deploy';
import { FormulaEvaluator } from '@jetstream/feature/formula-evaluator';
import { LoadRecords } from '@jetstream/feature/load-records';
import { LoadRecordsMultiObject } from '@jetstream/feature/load-records-multi-object';
import { ManagePermissions, ManagePermissionsEditor, ManagePermissionsSelection } from '@jetstream/feature/manage-permissions';
import {
  AccessExplainer,
  PermissionAnalysis,
  PermissionAnalysisSelection,
  PermissionAnalysisView,
} from '@jetstream/feature/permission-analysis';
import { PlatformEventMonitor } from '@jetstream/feature/platform-event-monitor';
import { Query, QueryBuilder, QueryResults } from '@jetstream/feature/query';
import { RecordTypeManagerSelection } from '@jetstream/feature/record-type-manager';
import { SalesforceApi } from '@jetstream/feature/salesforce-api';
import { SetupAuditTrail } from '@jetstream/feature/setup-audit-trail';
import { SObjectExport } from '@jetstream/feature/sobject-export';
import { MassUpdateRecords, MassUpdateRecordsDeployment, MassUpdateRecordsSelection } from '@jetstream/feature/update-records';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { appActionObservable, AppActionTypes } from '@jetstream/shared/ui-utils';
import { AppHome, AppLoading, ErrorBoundaryFallback, Feedback, HeaderNavbar, NavigationBlocker, ToolAccessGuard } from '@jetstream/ui-core';
import { Suspense, useEffect } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Navigate, Route, Routes, useNavigate } from 'react-router';
import { AppWrapper } from '../../core/AppWrapper';
import { applyExtensionThemeBeforeMount } from '../../core/ExtensionThemeApplier';
import { useExtensionColorScheme } from '../../hooks/useExtensionColorScheme';
import { initAndRenderReact } from '../../utils/web-extension.utils';

applyExtensionThemeBeforeMount().finally(() => {
  initAndRenderReact(
    <AppWrapper>
      <App />
    </AppWrapper>,
  );
});

const pageUrl = new URL(location.href);
const searchParams = pageUrl.searchParams;
const url = searchParams.get('url');
const action = searchParams.get('action') as AppActionTypes | undefined;
const actionValue = searchParams.get('actionValue');

searchParams.delete('action');
searchParams.delete('actionValue');

window.history.replaceState({}, '', pageUrl);

export function App() {
  const navigate = useNavigate();
  const [colorScheme, setColorScheme] = useExtensionColorScheme();

  useEffect(() => {
    if (url) {
      navigate(decodeURIComponent(url));
    } else if (action === 'VIEW_RECORD' && actionValue) {
      appActionObservable.next({ action, payload: { recordId: actionValue } });
    } else if (action === 'EDIT_RECORD' && actionValue) {
      appActionObservable.next({ action, payload: { recordId: actionValue } });
    } else if (action === 'CREATE_RECORD' && actionValue) {
      appActionObservable.next({ action, payload: { objectName: actionValue } });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <NavigationBlocker />
      <HeaderNavbar isBillingEnabled={false} isEmbeddedApp colorScheme={colorScheme} onColorSchemeChange={setColorScheme} />
      <main
        id={MAIN_CONTENT_ID}
        tabIndex={-1}
        style={{ outline: 'none' }}
        className="app-container slds-p-horizontal_xx-small slds-p-vertical_xx-small"
        data-testid="content"
      >
        <Suspense fallback={<AppLoading />}>
          <ErrorBoundary FallbackComponent={ErrorBoundaryFallback}>
            <Routes>
              <Route element={<ToolAccessGuard />}>
                <Route path={APP_ROUTES.HOME.ROUTE} element={<AppHome hideConnectedAppBanner showAlternativeAppFormats={false} />} />
                <Route path={APP_ROUTES.QUERY.ROUTE} element={<Query />}>
                  <Route index element={<QueryBuilder />} />
                  <Route path="results" element={<QueryResults />} />
                  <Route path="*" element={<Navigate to=".." />} />
                </Route>

                <Route path="*" element={<Navigate to={APP_ROUTES.HOME.ROUTE} />} />
                <Route path={APP_ROUTES.LOAD.ROUTE} element={<LoadRecords />} />
                <Route path={APP_ROUTES.LOAD_MULTIPLE.ROUTE} element={<LoadRecordsMultiObject />} />
                <Route path={APP_ROUTES.AUTOMATION_CONTROL.ROUTE} element={<AutomationControl />}>
                  <Route index element={<AutomationControlSelection />} />
                  <Route path="editor" element={<AutomationControlEditor />} />
                  <Route path="*" element={<Navigate to=".." />} />
                </Route>
                <Route path={APP_ROUTES.PERMISSION_MANAGER.ROUTE} element={<ManagePermissions />}>
                  <Route index element={<ManagePermissionsSelection />} />
                  <Route path="editor" element={<ManagePermissionsEditor />} />
                  <Route path="*" element={<Navigate to=".." />} />
                </Route>
                <Route path={APP_ROUTES.PERMISSION_ANALYSIS.ROUTE} element={<PermissionAnalysis />}>
                  <Route index element={<PermissionAnalysisSelection />} />
                  <Route path="analysis" element={<PermissionAnalysisView />} />
                  <Route path="*" element={<Navigate to=".." />} />
                </Route>
                <Route path={APP_ROUTES.ACCESS_EXPLAINER.ROUTE} element={<AccessExplainer />} />
                <Route path={APP_ROUTES.DATA_ANALYSIS.ROUTE} element={<DataAnalysis />}>
                  <Route index element={<DataAnalysisSelection />} />
                  <Route path="analysis" element={<FieldUsageAnalysisView />} />
                  <Route path="*" element={<Navigate to=".." />} />
                </Route>
                <Route path={APP_ROUTES.DEPLOY_METADATA.ROUTE} element={<DeployMetadata />}>
                  <Route index element={<DeployMetadataSelection />} />
                  <Route path="deploy" element={<DeployMetadataDeployment />} />
                  <Route path="*" element={<Navigate to=".." />} />
                </Route>
                <Route path={APP_ROUTES.CREATE_FIELDS.ROUTE} element={<CreateObjectAndFields />}>
                  <Route index element={<CreateFieldsSelection />} />
                  <Route path="configurator" element={<CreateFields />} />
                  <Route path="*" element={<Navigate to=".." />} />
                </Route>
                <Route path={APP_ROUTES.FORMULA_EVALUATOR.ROUTE} element={<FormulaEvaluator />} />
                <Route path={APP_ROUTES.RECORD_TYPE_MANAGER.ROUTE} element={<RecordTypeManagerSelection />} />
                <Route path={APP_ROUTES.LOAD_MASS_UPDATE.ROUTE} element={<MassUpdateRecords />}>
                  <Route index element={<MassUpdateRecordsSelection />} />
                  <Route path="deployment" element={<MassUpdateRecordsDeployment />} />
                  <Route path="*" element={<Navigate to=".." />} />
                </Route>
                <Route path={APP_ROUTES.DATA_HISTORY.ROUTE} element={<DataHistory />} />
                <Route path={APP_ROUTES.ANON_APEX.ROUTE} element={<AnonymousApex />} />
                <Route path={APP_ROUTES.APEX_TESTS.ROUTE} element={<ApexTestRunner />} />
                <Route path={APP_ROUTES.SALESFORCE_API.ROUTE} element={<SalesforceApi />} />
                <Route path={APP_ROUTES.DEBUG_LOG_VIEWER.ROUTE} element={<DebugLogViewer />} />
                <Route path={APP_ROUTES.SETUP_AUDIT_TRAIL.ROUTE} element={<SetupAuditTrail />} />
                <Route path={APP_ROUTES.PLATFORM_EVENT_MONITOR.ROUTE} element={<PlatformEventMonitor />} />
                <Route path={APP_ROUTES.OBJECT_EXPORT.ROUTE} element={<SObjectExport />} />
                <Route path={APP_ROUTES.FEEDBACK_SUPPORT.ROUTE} element={<Feedback />} />
                {/* <Route path={APP_ROUTES.SETTINGS.ROUTE} element={<Settings />} /> */}
              </Route>
            </Routes>
          </ErrorBoundary>
        </Suspense>
      </main>
    </div>
  );
}
