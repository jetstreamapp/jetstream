import type { MigrationRecipe } from '@jetstream/data-migration-engine';
import { isPackageHistoryKey } from '@jetstream/data-migration-engine';
import { MIME_TYPES } from '@jetstream/shared/constants';
import { saveFile } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { ConfirmationModalPromise, EmptyState, Grid, OpenRoadIllustration, ScopedNotification, Spinner } from '@jetstream/ui';
import { ConfirmPageChange, OrgsCombobox } from '@jetstream/ui-core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDeleteButton } from './ConfirmDeleteButton';
import {
  clearIdMap,
  deleteRecipe,
  deleteRun,
  getStorageEstimate,
  getStoredRunStatus,
  listIdMapPairs,
  listRecipes,
  listRuns,
  saveRecipe,
  type MigrationRunSummary,
  type SavedRecipe,
} from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { describeRun, getDeleteWarning, isRunFinished, listActiveRunIds } from './migration-run-status';
import { formatBytes, getOrgLabel, getTargetOrgBlockReason, parseRecipeFile, sumCounts } from './migration-ui-utils';

const ACTIVE_RELOAD_MS = 2000;

interface MigrationHomeProps {
  orgs: SalesforceOrgUi[];
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  onNew: (recipe?: MigrationRecipe) => void;
  onOpen: (runId: string) => void;
  onLoadPackage: (file: File, targetOrg: SalesforceOrgUi, onProgress: (message: string) => void) => Promise<void>;
}

/** Every migration kept on this device, saved recipes, and the ways to start a new one */
export const MigrationHome = ({ orgs, headerActions, canWrite, writeDeniedReason, onNew, onOpen, onLoadPackage }: MigrationHomeProps) => {
  const [runs, setRuns] = useState<MigrationRunSummary[]>([]);
  const [activeRunIds, setActiveRunIds] = useState<Set<string>>(new Set());
  const [recipes, setRecipes] = useState<SavedRecipe[]>([]);
  const [storage, setStorage] = useState<{ usedBytes: number | null; quotaBytes: number | null }>({ usedBytes: null, quotaBytes: null });
  const [remembered, setRemembered] = useState<Awaited<ReturnType<typeof listIdMapPairs>>>([]);
  const [error, setError] = useState<string | null>(null);
  const [packageFile, setPackageFile] = useState<File | null>(null);
  const [packageTarget, setPackageTarget] = useState<SalesforceOrgUi | null>(null);
  const [working, setWorking] = useState(false);
  const [packageProgress, setPackageProgress] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const packageInput = useRef<HTMLInputElement>(null);
  const recipeInput = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    try {
      // Before the list: a migration saves where it stopped before it is no longer active
      const loadedActiveRunIds = await listActiveRunIds();
      const [loadedRuns, loadedRecipes, estimate, pairs] = await Promise.all([
        listRuns(),
        listRecipes(),
        getStorageEstimate(),
        listIdMapPairs(),
      ]);
      setActiveRunIds(loadedActiveRunIds);
      setRemembered(pairs);
      // Newest first already, and the ones that still need work before the ones that are done
      setRuns([...loadedRuns.filter((run) => !isRunFinished(run)), ...loadedRuns.filter(isRunFinished)]);
      setRecipes(loadedRecipes);
      setStorage(estimate);
      setLoaded(true);
    } catch (ex) {
      setError(getErrorMessage(ex));
    }
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  // A migration that was just left still has to stop, and one in another tab goes on
  useEffect(() => {
    if (!activeRunIds.size) {
      return;
    }
    const timer = setTimeout(reload, ACTIVE_RELOAD_MS);
    return () => clearTimeout(timer);
  }, [activeRunIds, reload]);

  async function handle(action: () => Promise<unknown>) {
    setError(null);
    setWorking(true);
    try {
      await action();
      await reload();
    } catch (ex) {
      setError(getErrorMessage(ex));
    } finally {
      setWorking(false);
    }
  }

  async function importRecipe(file: File | undefined) {
    if (!file) {
      return;
    }
    await handle(async () => {
      await saveRecipe(parseRecipeFile(await file.text()));
    });
  }

  /** What undo needs is stored with the migration, so deleting one that wrote records is not only a clean-up */
  async function removeRun(run: MigrationRunSummary) {
    const stored = await getStoredRunStatus(run.id).catch(() => null);
    // What the list says still counts: it is what decided that no other question was asked
    const warning = (stored && getDeleteWarning({ ...run, ...stored })) ?? getDeleteWarning(run);
    const confirmed =
      !warning || (await ConfirmationModalPromise({ header: `Delete ${run.name}?`, content: warning, confirm: 'Delete migration' }));
    if (confirmed) {
      await handle(() => deleteRun(run.id));
    }
  }

  function loadPackage(file: File, targetOrg: SalesforceOrgUi) {
    setPackageProgress('Reading the package…');
    handle(() => onLoadPackage(file, targetOrg, setPackageProgress).finally(() => setPackageProgress(null)));
  }

  function getOrgName(orgId: string) {
    if (isPackageHistoryKey(orgId)) {
      return 'Package without a source org';
    }
    const org = orgs.find(({ organizationId }) => organizationId === orgId);
    return org ? getOrgLabel(org) : `${orgId} (not connected)`;
  }

  const packageTargetBlockReason = getTargetOrgBlockReason(null, packageTarget);
  const isEmpty = loaded && runs.length === 0;
  const newMigrationButton = (
    <button
      className="slds-button slds-button_brand"
      disabled={!canWrite}
      title={canWrite ? undefined : writeDeniedReason}
      onClick={() => onNew()}
    >
      New migration
    </button>
  );

  return (
    <div className="slds-p-around_medium" data-testid="migration-home">
      {working && <Spinner />}
      <ConfirmPageChange actionInProgress={working && !!packageFile} />
      {error && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {error}
        </ScopedNotification>
      )}
      {packageFile && (
        <div className="slds-box slds-m-top_small" data-testid="migration-package-form">
          <h3 className="slds-text-heading_small">Load {packageFile.name}</h3>
          <Grid gutters verticalAlign="end" className="slds-m-top_x-small">
            <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-2">
              <OrgsCombobox
                orgs={orgs}
                selectedOrg={packageTarget}
                label="Target org"
                hideLabel={false}
                isRequired
                placeholder="Select an org"
                onSelected={setPackageTarget}
              />
              {packageTargetBlockReason && (
                <p className="slds-text-color_error slds-m-top_xx-small slds-p-horizontal_small">{packageTargetBlockReason}</p>
              )}
            </div>
            <div className="slds-col">
              <button
                className="slds-button slds-button_brand"
                disabled={!packageTarget || !!packageTargetBlockReason || working || !canWrite}
                title={canWrite ? (packageTargetBlockReason ?? undefined) : writeDeniedReason}
                onClick={() => packageTarget && loadPackage(packageFile, packageTarget)}
              >
                Load package
              </button>
              <button className="slds-button slds-button_neutral" disabled={working} onClick={() => setPackageFile(null)}>
                Cancel
              </button>
            </div>
          </Grid>
          {packageProgress && (
            <p className="slds-text-color_weak slds-m-top_x-small" aria-live="polite">
              {packageProgress}
            </p>
          )}
        </div>
      )}

      {isEmpty && !packageFile && (
        <EmptyState
          headline="No migrations yet"
          subHeading="Copy records, and the records related to them, from one org to another."
          illustration={<OpenRoadIllustration />}
        >
          {newMigrationButton}
          <dl className="slds-m-top_medium slds-text-align_left slds-container_small slds-container_center">
            <dt className="slds-text-title_bold">Recipe</dt>
            <dd className="slds-m-bottom_x-small">Saved objects, filters and settings. Contains no records.</dd>
            <dt className="slds-text-title_bold">Package</dt>
            <dd>Settings and records in one file, to load into another org without a connection to the source org.</dd>
          </dl>
        </EmptyState>
      )}
      {runs.length > 0 && <h3 className="slds-text-heading_small">Migrations</h3>}
      {runs.length > 0 && (
        <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small" data-testid="migration-runs-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">From → to</th>
              <th scope="col">Status</th>
              <th scope="col" className="slds-text-align_right">
                Records
              </th>
              <th scope="col">Last updated</th>
              <th scope="col">
                <span className="slds-assistive-text">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <th scope="row" className="slds-cell-wrap">
                  <button className="slds-button slds-text-align_left" onClick={() => onOpen(run.id)}>
                    {run.name}
                  </button>
                </th>
                <td className="slds-cell-wrap">
                  {run.sourceOrgLabel ?? 'Package'} → {run.targetOrgLabel}
                </td>
                <td className="slds-cell-wrap">{describeRun(run, activeRunIds.has(run.id))}</td>
                <td className="slds-text-align_right">{sumCounts(run.counts).toLocaleString()}</td>
                <td>{new Date(run.updatedAt).toLocaleString()}</td>
                <td className="slds-text-align_right">
                  <button
                    className="slds-button slds-button_neutral"
                    aria-label={`${isRunFinished(run) ? 'Open' : 'Continue'} ${run.name}`}
                    onClick={() => onOpen(run.id)}
                  >
                    {isRunFinished(run) ? 'Open' : 'Continue'}
                  </button>
                  <ConfirmDeleteButton
                    itemName={run.name}
                    skipConfirm={!!getDeleteWarning(run)}
                    title={`Delete ${run.name} and its records from this device`}
                    disabled={working}
                    onDelete={() => removeRun(run)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {runs.length > 0 && storage.usedBytes !== null && storage.quotaBytes !== null && (
        <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
          Local storage: {formatBytes(storage.usedBytes)} of {formatBytes(storage.quotaBytes)} used
        </p>
      )}

      {recipes.length > 0 && <h3 className="slds-text-heading_small slds-m-top_medium">Saved recipes</h3>}
      {recipes.length > 0 && (
        <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small" data-testid="migration-recipes-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Starts from</th>
              <th scope="col">Saved</th>
              <th scope="col">
                <span className="slds-assistive-text">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {recipes.map((saved) => (
              <tr key={saved.id}>
                <th scope="row">{saved.name}</th>
                <td>{saved.recipe.roots.map(({ sobject }) => sobject).join(', ')}</td>
                <td>{new Date(saved.updatedAt).toLocaleDateString()}</td>
                <td className="slds-text-align_right">
                  <button
                    className="slds-button slds-button_neutral"
                    disabled={!canWrite}
                    title={canWrite ? undefined : writeDeniedReason}
                    onClick={() => onNew(saved.recipe)}
                  >
                    Use
                  </button>
                  <button
                    className="slds-button slds-button_neutral"
                    onClick={() =>
                      saveFile(
                        JSON.stringify(saved.recipe, null, 2),
                        `${saved.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.recipe.json`,
                        MIME_TYPES.JSON,
                      )
                    }
                  >
                    Export
                  </button>
                  <ConfirmDeleteButton itemName={saved.name} disabled={working} onDelete={() => handle(() => deleteRecipe(saved.id))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {remembered.length > 0 && (
        <>
          <h3 className="slds-text-heading_small slds-m-top_medium">Previously migrated records</h3>
          <p className="slds-text-color_weak">
            Used to update these records in later migrations instead of creating duplicates, and to notice in an undo that a later migration
            wrote the same record.
          </p>
          <table
            className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small"
            data-testid="migration-remembered-table"
          >
            <thead>
              <tr>
                <th scope="col">From → to</th>
                <th scope="col" className="slds-text-align_right">
                  Records
                </th>
                <th scope="col">
                  <span className="slds-assistive-text">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {remembered.map(({ sourceOrgId, targetOrgId, count }) => (
                <tr key={`${sourceOrgId}-${targetOrgId}`}>
                  <th scope="row">
                    {getOrgName(sourceOrgId)} → {getOrgName(targetOrgId)}
                  </th>
                  <td className="slds-text-align_right">{count.toLocaleString()}</td>
                  <td className="slds-text-align_right">
                    <ConfirmDeleteButton
                      itemName={`the record history from ${getOrgName(sourceOrgId)} to ${getOrgName(targetOrgId)}`}
                      title="Delete this history, for example after a sandbox refresh"
                      disabled={working}
                      onDelete={() => handle(() => clearIdMap(sourceOrgId, targetOrgId))}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <input
        ref={packageInput}
        type="file"
        accept=".zip"
        hidden
        data-testid="migration-package-input"
        onChange={(event) => {
          setPackageFile(event.target.files?.[0] ?? null);
          setPackageTarget(null);
          event.target.value = '';
        }}
      />
      <input
        ref={recipeInput}
        type="file"
        accept=".json"
        hidden
        onChange={(event) => {
          importRecipe(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      <HeaderActionsPortal container={headerActions}>
        <button className="slds-button slds-button_neutral" onClick={() => recipeInput.current?.click()}>
          Import recipe
        </button>
        {!packageFile && (
          <button
            className="slds-button slds-button_neutral"
            disabled={!canWrite}
            title={canWrite ? undefined : writeDeniedReason}
            onClick={() => packageInput.current?.click()}
          >
            Load package
          </button>
        )}
        {/* The empty page and the package form have the main action themselves */}
        {!isEmpty && !packageFile && newMigrationButton}
      </HeaderActionsPortal>
    </div>
  );
};
