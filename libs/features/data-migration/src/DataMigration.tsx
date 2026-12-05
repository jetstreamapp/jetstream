import { css } from '@emotion/react';
import type { MigrationRecipe } from '@jetstream/data-migration-engine';
import { MigrationController, readPackageManifest } from '@jetstream/data-migration-engine';
import { TITLES } from '@jetstream/shared/constants';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { useTitle } from '@jetstream/shared/ui-utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { Page, PageHeader, PageHeaderActions, PageHeaderRow, PageHeaderTitle } from '@jetstream/ui';
import {
  applicationCookieState,
  hasPaidPlanState,
  salesforceOrgsState,
  selectedOrgState,
  useFeatureFlag,
  useOperationAccess,
} from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useState } from 'react';
import { Navigate } from 'react-router';
import { JetstreamOrgClient } from './data/jetstream-org-client';
import { createRun, deleteRun } from './data/migration-registry';
import { readPackageZip } from './migration-downloads';
import { getOrgLabel } from './migration-ui-utils';
import { MigrationHome } from './MigrationHome';
import { MigrationProject } from './MigrationProject';
import { MigrationScope } from './MigrationScope';
import { PACKAGE_META_CHUNK, type PackageMeta } from './useMigrationRun';

/** Free plans can try the tool on a small set of records; larger migrations are part of the paid plans */
const FREE_PLAN_MAX_RECORDS = 2_000;
const PAID_PLAN_MAX_RECORDS = 5_000_000;

type View =
  | { kind: 'home' }
  | { kind: 'scope'; recipe: MigrationRecipe | null; targetOrgUniqueId?: string | null }
  | { kind: 'project'; runId: string };

/**
 * The header buttons are portalled into one element, so they are spaced with `gap` like every other page header
 * and the SLDS adjacent-sibling margin is cancelled to avoid doubling up.
 */
const headerActionStyles = css`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.25rem;

  && .slds-button,
  && .slds-button-group {
    margin-left: 0;
  }
`;

export const DataMigration = () => {
  useTitle(TITLES.DATA_MIGRATION);
  const enabled = useFeatureFlag('data-migration');
  const sourceOrg = useAtomValue(selectedOrgState);
  const orgs = useAtomValue(salesforceOrgsState);
  const hasPaidPlan = useAtomValue(hasPaidPlanState);
  const { defaultApiVersion } = useAtomValue(applicationCookieState);
  const { allowed: canWrite, deniedReason } = useOperationAccess('records.write');
  // Undo deletes the records a migration created, which is its own operation in an access profile
  const { allowed: canDelete, deniedReason: deleteDeniedReason } = useOperationAccess('records.delete');
  const [headerActions, setHeaderActions] = useState<HTMLElement | null>(null);
  const [headerStatus, setHeaderStatus] = useState<HTMLElement | null>(null);
  const [view, setView] = useState<View>({ kind: 'home' });
  const maxRecords = hasPaidPlan ? PAID_PLAN_MAX_RECORDS : FREE_PLAN_MAX_RECORDS;

  if (!enabled) {
    return <Navigate to={APP_ROUTES.HOME.ROUTE} replace />;
  }

  async function startFromScope(recipe: MigrationRecipe, targetOrg: SalesforceOrgUi) {
    const { runId, db } = await createRun(recipe, {
      sourceOrgUniqueId: sourceOrg.uniqueId,
      sourceOrgLabel: getOrgLabel(sourceOrg),
      targetOrgUniqueId: targetOrg.uniqueId,
      targetOrgLabel: getOrgLabel(targetOrg),
    });
    // The project screen opens its own connection; one left open here would block deleting the run
    db.close();
    setView({ kind: 'project', runId });
  }

  /** A package carries its own recipe and records, so no source org is involved: its rows are staged and resolved against the target */
  async function loadPackage(file: File, targetOrg: SalesforceOrgUi) {
    const reader = await readPackageZip(file);
    const { manifest, sourceDescribes } = await readPackageManifest(reader);
    const recipe = { ...manifest.recipe, options: { ...manifest.recipe.options, maxRecords } };
    const { runId, db } = await createRun(recipe, {
      sourceOrgUniqueId: null,
      sourceOrgLabel: null,
      targetOrgUniqueId: targetOrg.uniqueId,
      targetOrgLabel: getOrgLabel(targetOrg),
    });
    try {
      const meta: PackageMeta = { sourceDescribes, keyPrefixes: manifest.keyPrefixes };
      await db.writeChunk('ids', PACKAGE_META_CHUNK, 0, [meta]);
      const controller = await MigrationController.create({
        recipe,
        source: null,
        sourceDescribes,
        keyPrefixes: manifest.keyPrefixes,
        target: new JetstreamOrgClient(targetOrg, defaultApiVersion),
        ledger: db,
        staging: db,
      });
      await controller.importPackage(reader, manifest);
    } catch (ex) {
      db.close();
      await deleteRun(runId);
      throw ex;
    }
    db.close();
    setView({ kind: 'project', runId });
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
            <div ref={setHeaderActions} css={headerActionStyles} />
          </PageHeaderActions>
        </PageHeaderRow>
        <PageHeaderRow>
          <div className="slds-page-header__col-meta" />
          {/* Each step shows where it is in the migration here, below the buttons */}
          <div
            ref={setHeaderStatus}
            css={css`
              min-height: 19px;
            `}
          />
        </PageHeaderRow>
      </PageHeader>
      <div style={{ overflowY: 'auto', height: 'calc(100vh - 12.5rem)' }}>
        {view.kind === 'home' && (
          <MigrationHome
            sourceOrg={sourceOrg}
            orgs={orgs}
            headerActions={headerActions}
            canWrite={canWrite}
            writeDeniedReason={deniedReason}
            onNew={(recipe) => setView({ kind: 'scope', recipe: recipe ?? null })}
            onOpen={(runId) => setView({ kind: 'project', runId })}
            onLoadPackage={loadPackage}
          />
        )}
        {view.kind === 'scope' && (
          // Everything chosen belongs to one source org, so switching it in the header starts a clean scope
          <MigrationScope
            key={sourceOrg.uniqueId}
            sourceOrg={sourceOrg}
            orgs={orgs}
            initialRecipe={view.recipe}
            initialTargetOrg={orgs.find(({ uniqueId }) => uniqueId === view.targetOrgUniqueId) ?? null}
            headerActions={headerActions}
            headerStatus={headerStatus}
            canWrite={canWrite}
            writeDeniedReason={deniedReason}
            maxRecords={maxRecords}
            onCancel={() => setView({ kind: 'home' })}
            onStart={startFromScope}
          />
        )}
        {view.kind === 'project' && (
          <MigrationProject
            key={view.runId}
            runId={view.runId}
            headerActions={headerActions}
            headerStatus={headerStatus}
            canWrite={canWrite}
            writeDeniedReason={deniedReason}
            canDelete={canDelete}
            deleteDeniedReason={deleteDeniedReason}
            onClose={() => setView({ kind: 'home' })}
            onStartOver={(recipe, targetOrgUniqueId) => setView({ kind: 'scope', recipe, targetOrgUniqueId })}
          />
        )}
      </div>
    </Page>
  );
};
