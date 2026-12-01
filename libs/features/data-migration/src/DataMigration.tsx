import { TITLES } from '@jetstream/shared/constants';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { useTitle } from '@jetstream/shared/ui-utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { Page, PageHeader, PageHeaderActions, PageHeaderRow, PageHeaderTitle } from '@jetstream/ui';
import { applicationCookieState, salesforceOrgsState, selectedOrgState, useFeatureFlag, useOperationAccess } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useCallback, useState } from 'react';
import { Navigate } from 'react-router';
import type { MigrationPlan } from './data-migration-datasets';
import type { MigrationData, MigrationSettings } from './data-migration-types';
import { getTargetOrgBlockReason } from './data-migration-utils';
import { DataMigrationMapping } from './DataMigrationMapping';
import { DataMigrationRecords, type MigrationSelection } from './DataMigrationRecords';
import { DataMigrationReview } from './DataMigrationReview';
import { DataMigrationRun } from './DataMigrationRun';
import { HeaderActionsPortal } from './HeaderActionsPortal';

type MigrationStep = 'records' | 'mapping' | 'review' | 'run';

const STEP_LABELS: Record<MigrationStep, string> = {
  records: 'Step 1 of 4: Choose records',
  mapping: 'Step 2 of 4: Fields and matching',
  review: 'Step 3 of 4: Review',
  run: 'Step 4 of 4: Migrate',
};

const INITIAL_SELECTION: MigrationSelection = {
  targetOrg: null,
  rootSobject: null,
  where: '',
  limit: 100,
  root: null,
  selectedRootIds: new Set(),
  relatedNodes: [],
};

export const DataMigration = () => {
  useTitle(TITLES.DATA_MIGRATION);
  const enabled = useFeatureFlag('data-migration');
  const sourceOrg = useAtomValue(selectedOrgState);
  const [headerActions, setHeaderActions] = useState<HTMLElement | null>(null);

  if (!enabled) {
    return <Navigate to={APP_ROUTES.HOME.ROUTE} replace />;
  }

  return (
    <Page testId="data-migration-page">
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle
            icon={{ type: 'standard', icon: 'data_streams' }}
            label="Data Migration"
            docsPath={APP_ROUTES.DATA_MIGRATION.DOCS}
          />
          <PageHeaderActions colType="actions" buttonType="separate">
            <div ref={setHeaderActions} className="slds-grid slds-grid_vertical-align-center" style={{ gap: '0.5rem' }} />
          </PageHeaderActions>
        </PageHeaderRow>
      </PageHeader>
      {/* Everything the user chose belongs to one source org, so switching it in the header starts a clean migration */}
      <DataMigrationFlow key={sourceOrg.uniqueId} sourceOrg={sourceOrg} headerActions={headerActions} />
    </Page>
  );
};

interface DataMigrationFlowProps {
  sourceOrg: SalesforceOrgUi;
  headerActions: HTMLElement | null;
}

const DataMigrationFlow = ({ sourceOrg, headerActions }: DataMigrationFlowProps) => {
  const [requestedStep, onStepChange] = useState<MigrationStep>('records');
  const orgs = useAtomValue(salesforceOrgsState);
  const { defaultApiVersion } = useAtomValue(applicationCookieState);
  const { allowed: canWrite, deniedReason } = useOperationAccess('records.write');
  const [selection, setSelection] = useState<MigrationSelection>(INITIAL_SELECTION);
  const [data, setData] = useState<MigrationData | null>(null);
  const [settings, setSettings] = useState<MigrationSettings | null>(null);
  const [plan, setPlan] = useState<MigrationPlan | null>(null);

  const { targetOrg } = selection;
  // Without records or a valid pair of orgs there is nothing to map or review, whatever step was asked for
  const step = !selection.root || !targetOrg || getTargetOrgBlockReason(sourceOrg, targetOrg) ? 'records' : requestedStep;

  const handleDataLoaded = useCallback((loadedData: MigrationData, defaultSettings: MigrationSettings) => {
    setData(loadedData);
    setSettings(defaultSettings);
  }, []);

  /** What was read from the orgs depends entirely on the selection, so any change to it invalidates everything after */
  function handleSelectionChange(nextSelection: MigrationSelection) {
    setSelection(nextSelection);
    setData(null);
    setSettings(null);
    setPlan(null);
  }

  function startOver() {
    handleSelectionChange(INITIAL_SELECTION);
    onStepChange('records');
  }

  return (
    <>
      <HeaderActionsPortal container={headerActions}>
        {/* The container is a flex row, so the label stays in front of the buttons each step adds */}
        <span className="slds-text-color_weak slds-m-right_x-small" style={{ order: -1 }}>
          {STEP_LABELS[step]}
        </span>
      </HeaderActionsPortal>
      {step === 'records' && (
        <DataMigrationRecords
          sourceOrg={sourceOrg}
          orgs={orgs}
          selection={selection}
          headerActions={headerActions}
          canWrite={canWrite}
          writeDeniedReason={deniedReason}
          onChange={handleSelectionChange}
          onContinue={() => onStepChange('mapping')}
        />
      )}
      {step === 'mapping' && targetOrg && (
        <DataMigrationMapping
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          selection={selection}
          data={data}
          settings={settings}
          headerActions={headerActions}
          onDataLoaded={handleDataLoaded}
          onSettingsChange={setSettings}
          onBack={() => onStepChange('records')}
          onContinue={() => onStepChange('review')}
        />
      )}
      {step === 'review' && targetOrg && data && settings && (
        <DataMigrationReview
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          apiVersion={defaultApiVersion}
          data={data}
          settings={settings}
          headerActions={headerActions}
          canWrite={canWrite}
          writeDeniedReason={deniedReason}
          onSettingsChange={setSettings}
          onBack={() => onStepChange('mapping')}
          onRun={(reviewedPlan) => {
            setPlan(reviewedPlan);
            onStepChange('run');
          }}
        />
      )}
      {step === 'run' && targetOrg && plan && selection.rootSobject && (
        <DataMigrationRun
          plan={plan}
          rootSobject={selection.rootSobject}
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          apiVersion={defaultApiVersion}
          headerActions={headerActions}
          canWrite={canWrite}
          writeDeniedReason={deniedReason}
          onBack={() => onStepChange('review')}
          onStartOver={startOver}
        />
      )}
    </>
  );
};
