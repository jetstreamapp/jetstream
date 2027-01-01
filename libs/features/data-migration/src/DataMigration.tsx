import { css } from '@emotion/react';
import type { MigrationRecipe, OrgInfo } from '@jetstream/data-migration-engine';
import {
  assertPackageTarget,
  assertTargetAllowed,
  getPackageRecipe,
  getPackageSourceOrgId,
  MigrationController,
  readPackageManifest,
} from '@jetstream/data-migration-engine';
import { TITLES } from '@jetstream/shared/constants';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { isCanvasApp, isDesktop, useTitle } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import {
  ConfirmationModalPromise,
  fireToast,
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderRow,
  PageHeaderTitle,
  Spinner,
} from '@jetstream/ui';
import { type DataMigrationHandoff, dataMigrationHandoffState, ToolNotAvailable } from '@jetstream/ui-core';
import {
  applicationCookieState,
  hasPaidPlanState,
  isBrowserExtensionState,
  salesforceOrgsState,
  selectedOrgStateWithoutPlaceholder,
  useFeatureFlag,
  useOperationAccess,
} from '@jetstream/ui/app-state';
import { useAtom, useAtomValue } from 'jotai';
import { useEffect, useRef, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router';
import { JetstreamOrgClient } from './data/jetstream-org-client';
import { createRun, deleteRun, idMapStore } from './data/migration-registry';
import { deleteUnwrittenRun, findRunToReplace, saveNameOnly } from './data/replaced-migration';
import { withRunLock } from './data/run-lock';
import { readPackageZip } from './migration-downloads';
import { describeReadProgress, getOrgLabel } from './migration-ui-utils';
import { MigrationHome } from './MigrationHome';
import { MigrationProject } from './MigrationProject';
import { MigrationScope } from './MigrationScope';
import { getQuerySelection, type QuerySelection } from './query-selection';
import { PACKAGE_META_CHUNK, type PackageMeta } from './useMigrationRun';

/** Free plans can try the tool on a small set of records; larger migrations are part of the paid plans */
const FREE_PLAN_MAX_RECORDS = 2_000;
const PAID_PLAN_MAX_RECORDS = 100_000;
/** The open migration is part of the address, so a refresh or a bookmark returns to it */
const RUN_PARAM = 'migration';

/** What step 1 is opened with from an existing migration */
interface MigrationSelection {
  recipe: MigrationRecipe;
  sourceOrgUniqueId: string;
  targetOrgUniqueId: string;
  /** The migration this selection is edited for. It is kept until the new one has taken over from it. */
  replacesRunId?: string;
}

type View =
  | { kind: 'home' }
  /** The query behind a selection from Query Results is being compared with the org */
  | { kind: 'preparing' }
  | { kind: 'scope'; recipe: MigrationRecipe | null; selection?: MigrationSelection; querySelection?: QuerySelection }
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
  const selectedOrg = useAtomValue(selectedOrgStateWithoutPlaceholder);
  const orgs = useAtomValue(salesforceOrgsState);
  const isBrowserExtension = useAtomValue(isBrowserExtensionState);
  // The other platforms are only available on paid plans
  const hasPaidPlan = useAtomValue(hasPaidPlanState) || isBrowserExtension || isDesktop() || isCanvasApp();
  const { defaultApiVersion } = useAtomValue(applicationCookieState);
  const { allowed: canWrite, deniedReason } = useOperationAccess('records.write');
  // Undo deletes the records a migration created, which is its own operation in an access profile
  const { allowed: canDelete, deniedReason: deleteDeniedReason } = useOperationAccess('records.delete');
  const [headerActions, setHeaderActions] = useState<HTMLElement | null>(null);
  const [headerStatus, setHeaderStatus] = useState<HTMLElement | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const openRunId = searchParams.get(RUN_PARAM);
  const [listView, setListView] = useState<Exclude<View, { kind: 'project' }>>({ kind: 'home' });
  const view: View = openRunId ? { kind: 'project', runId: openRunId } : listView;
  const maxRecords = hasPaidPlan ? PAID_PLAN_MAX_RECORDS : FREE_PLAN_MAX_RECORDS;
  const upgradeMaxRecords = hasPaidPlan ? null : PAID_PLAN_MAX_RECORDS;

  function setView(nextView: View) {
    // Step 1 is done once a migration opens. Going back in the browser from there leads to the list, not to an old form.
    setListView(nextView.kind === 'project' ? { kind: 'home' } : nextView);
    setSearchParams((params) => {
      if (nextView.kind === 'project') {
        params.set(RUN_PARAM, nextView.runId);
      } else {
        params.delete(RUN_PARAM);
      }
      return params;
    });
  }

  const [handoff, setHandoff] = useAtom(dataMigrationHandoffState);
  const takenHandoff = useRef<DataMigrationHandoff | null>(null);
  const startedHandoff = useRef<DataMigrationHandoff | null>(null);
  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  // Taken once: it is cleared before anything else happens, so neither a remount nor going back starts it again
  useEffect(() => {
    if (!handoff || takenHandoff.current === handoff) {
      return;
    }
    takenHandoff.current = handoff;
    setHandoff(null);
    if (enabled && canWrite) {
      startFromQuery(handoff);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoff]);

  /** Opens step 1 with records selected in Query Results. The source is the org the query ran in. */
  async function startFromQuery(nextHandoff: DataMigrationHandoff) {
    const isOpen = view.kind === 'project';
    const confirmed =
      view.kind === 'home' ||
      (await ConfirmationModalPromise({
        header: 'Start a new migration?',
        content: isOpen
          ? 'The open migration is closed and stays in the list. The records selected in Query Results are used for a new one.'
          : 'The selection on this page is replaced by the records selected in Query Results.',
        confirm: 'Start new migration',
      }));
    if (!confirmed || !isMounted.current) {
      return;
    }
    const sourceOrg = orgs.find(({ uniqueId }) => uniqueId === nextHandoff.orgUniqueId);
    if (!sourceOrg) {
      fireToast({ type: 'error', message: 'The org of the query is not connected anymore. Select the records again.' });
      return;
    }
    startedHandoff.current = nextHandoff;
    if (isOpen) {
      setView({ kind: 'preparing' });
    } else {
      setListView({ kind: 'preparing' });
    }
    try {
      const client = new JetstreamOrgClient(sourceOrg, defaultApiVersion);
      const querySelection = await getQuerySelection(nextHandoff, (sobject) => client.describe(sobject));
      // Not when another selection was started since
      if (startedHandoff.current === nextHandoff) {
        setListView({ kind: 'scope', recipe: null, querySelection });
      }
    } catch (ex) {
      setListView({ kind: 'home' });
      fireToast({ type: 'error', message: `The selected records could not be used. Select them again. ${getErrorMessage(ex)}` });
    }
  }

  if (!enabled) {
    return <Navigate to={APP_ROUTES.HOME.ROUTE} replace />;
  }

  // Everything here leads to writing records, so nothing is read for a member who cannot
  if (!canWrite) {
    return <ToolNotAvailable description={deniedReason} />;
  }

  async function startFromScope(
    selectedRecipe: MigrationRecipe,
    sourceOrg: SalesforceOrgUi,
    targetOrg: SalesforceOrgUi,
    replacesRunId: string | undefined,
    readsAgain = false,
  ) {
    // One that is read again can come from another plan
    const recipe = { ...selectedRecipe, options: { ...selectedRecipe.options, maxRecords } };
    // Before the migration is created, so one that cannot be written never replaces the one being edited
    await assertTargetAllowed(new JetstreamOrgClient(targetOrg, defaultApiVersion));
    const orgIds = { sourceOrgUniqueId: sourceOrg.uniqueId, targetOrgUniqueId: targetOrg.uniqueId };
    if (replacesRunId && !readsAgain && (await saveNameOnly(replacesRunId, recipe, orgIds))) {
      setView({ kind: 'project', runId: replacesRunId });
      return;
    }
    const replaces = replacesRunId ? await findRunToReplace(replacesRunId, readsAgain) : undefined;
    const { runId, db } = await createRun(
      recipe,
      { ...orgIds, sourceOrgLabel: getOrgLabel(sourceOrg), targetOrgLabel: getOrgLabel(targetOrg) },
      replaces,
    );
    // The project screen opens its own connection; one left open here would block deleting the run
    db.close();
    // The replaced migration is deleted once the new one has read its records. This one never got that far itself.
    if (replacesRunId && replaces?.runId !== replacesRunId) {
      try {
        await deleteUnwrittenRun(replacesRunId);
      } catch (ex) {
        fireToast({ type: 'warning', message: `The previous version of this migration was kept. ${getErrorMessage(ex)}` });
      }
    }
    setView({ kind: 'project', runId });
  }

  /** A package carries its own recipe and records, so no source org is involved: its rows are staged and resolved against the target */
  async function loadPackage(file: File, targetOrg: SalesforceOrgUi, onProgress?: (message: string) => void) {
    const target = new JetstreamOrgClient(targetOrg, defaultApiVersion);
    await assertTargetAllowed(target);
    const reader = await readPackageZip(file);
    const { manifest, sourceDescribes } = await readPackageManifest(reader);
    // Before the migration is created, so choosing the wrong org leaves nothing behind
    await assertPackageTarget(target, reader, manifest);
    const packageRecipe = await getPackageRecipe(target, reader, manifest, sourceDescribes);
    const recipe = { ...packageRecipe, options: { ...packageRecipe.options, maxRecords } };
    const { runId, db } = await createRun(recipe, {
      sourceOrgUniqueId: null,
      sourceOrgLabel: null,
      targetOrgUniqueId: targetOrg.uniqueId,
      targetOrgLabel: getOrgLabel(targetOrg),
    });
    try {
      // Another tab lists the migration already, and must not open or delete it half way
      const { acquired } = await withRunLock(runId, async () => {
        // What the package says about its source. Its users and address are not part of it, and nothing needs them.
        const sourceOrgId = getPackageSourceOrgId(manifest);
        const sourceInfo: OrgInfo | null =
          manifest.source && sourceOrgId
            ? {
                orgId: sourceOrgId,
                label: manifest.source.label,
                sandboxName: manifest.source.sandboxName ?? null,
                isSandbox: !!manifest.source.sandboxName,
                userId: '',
                instanceUrl: '',
              }
            : null;
        const meta: PackageMeta = { sourceDescribes, keyPrefixes: manifest.keyPrefixes, sourceInfo };
        await db.writeChunk('ids', PACKAGE_META_CHUNK, 0, [meta]);
        const controller = await MigrationController.create({
          recipe,
          source: null,
          sourceDescribes,
          keyPrefixes: manifest.keyPrefixes,
          sourceInfo,
          target,
          ledger: db,
          staging: db,
          // Records this package wrote to the target before are found again instead of inserted a second time
          idMap: idMapStore,
          onProgress: (event) => onProgress?.(describeReadProgress(event, (sobject) => sourceDescribes[sobject]?.label ?? sobject)),
        });
        await controller.importPackage(reader, manifest);
      });
      if (!acquired) {
        throw new Error('The package was not loaded, because this migration is open in another tab or window. Load it again.');
      }
    } catch (ex) {
      db.close();
      // The reason it failed matters more than a migration that stays in the list
      await deleteRun(runId).catch(() => undefined);
      throw ex;
    }
    db.close();
    setView({ kind: 'project', runId });
  }

  const scopeSourceOrgId =
    view.kind === 'scope' ? (view.selection?.sourceOrgUniqueId ?? view.querySelection?.sourceOrgUniqueId) : undefined;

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
            orgs={orgs}
            headerActions={headerActions}
            canWrite={canWrite}
            writeDeniedReason={deniedReason}
            onNew={(recipe) => setView({ kind: 'scope', recipe: recipe ?? null })}
            onOpen={(runId) => setView({ kind: 'project', runId })}
            onLoadPackage={loadPackage}
          />
        )}
        {view.kind === 'preparing' && <Spinner />}
        {view.kind === 'scope' && (
          <MigrationScope
            orgs={orgs}
            initialSourceOrg={(scopeSourceOrgId ? orgs.find(({ uniqueId }) => uniqueId === scopeSourceOrgId) : selectedOrg) ?? null}
            initialTargetOrg={orgs.find(({ uniqueId }) => uniqueId === view.selection?.targetOrgUniqueId) ?? null}
            initialRecipe={view.recipe}
            querySelection={view.querySelection}
            isEditing={!!view.selection?.replacesRunId}
            headerActions={headerActions}
            headerStatus={headerStatus}
            canWrite={canWrite}
            writeDeniedReason={deniedReason}
            maxRecords={maxRecords}
            upgradeMaxRecords={upgradeMaxRecords}
            onCancel={() =>
              setView(view.selection?.replacesRunId ? { kind: 'project', runId: view.selection.replacesRunId } : { kind: 'home' })
            }
            onStart={(recipe, sourceOrg, targetOrg) => startFromScope(recipe, sourceOrg, targetOrg, view.selection?.replacesRunId)}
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
            maxRecords={maxRecords}
            upgradeMaxRecords={upgradeMaxRecords}
            onClose={() => setView({ kind: 'home' })}
            onOpenMigration={(runId) => setView({ kind: 'project', runId })}
            onEditSelection={(selection: MigrationSelection) => setView({ kind: 'scope', recipe: selection.recipe, selection })}
            onReadAgain={(recipe, sourceOrg, targetOrg) => startFromScope(recipe, sourceOrg, targetOrg, view.runId, true)}
          />
        )}
      </div>
    </Page>
  );
};
