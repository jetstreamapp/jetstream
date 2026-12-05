import type { MigrationRecipe } from '@jetstream/data-migration-engine';
import { normalizeRecipe } from '@jetstream/data-migration-engine';
import { MIME_TYPES } from '@jetstream/shared/constants';
import { saveFile } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { EmptyState, Grid, OpenRoadIllustration, ScopedNotification } from '@jetstream/ui';
import { OrgsCombobox } from '@jetstream/ui-core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDeleteButton } from './ConfirmDeleteButton';
import {
  deleteRecipe,
  deleteRun,
  getStorageEstimate,
  listRecipes,
  listRuns,
  saveRecipe,
  type MigrationRunSummary,
  type SavedRecipe,
} from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { PROBLEM_STATES, formatBytes, sumCounts } from './migration-ui-utils';

const PHASE_LABELS: Record<MigrationRunSummary['phase'], string> = {
  new: 'Not started',
  extracting: 'Reading records',
  extracted: 'Records read',
  resolving: 'Reading records',
  resolved: 'Ready to review',
  loading: 'Writing records',
  loaded: 'Finished',
  undoing: 'Undoing',
  undone: 'Undone',
};

interface MigrationHomeProps {
  sourceOrg: SalesforceOrgUi;
  orgs: SalesforceOrgUi[];
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  onNew: (recipe?: MigrationRecipe) => void;
  onOpen: (runId: string) => void;
  onLoadPackage: (file: File, targetOrg: SalesforceOrgUi) => Promise<void>;
}

function describeRun({ phase, status, counts }: MigrationRunSummary) {
  const problems = sumCounts(counts, PROBLEM_STATES);
  const label =
    status === 'paused' && phase !== 'loaded'
      ? `${PHASE_LABELS[phase]} (paused)`
      : status === 'failed'
        ? `${PHASE_LABELS[phase]} (stopped)`
        : PHASE_LABELS[phase];
  return problems && phase === 'loaded' ? `${label}, ${problems.toLocaleString()} not written` : label;
}

/** Every migration kept on this device, saved recipes, and the ways to start a new one */
export const MigrationHome = ({ orgs, headerActions, canWrite, writeDeniedReason, onNew, onOpen, onLoadPackage }: MigrationHomeProps) => {
  const [runs, setRuns] = useState<MigrationRunSummary[]>([]);
  const [recipes, setRecipes] = useState<SavedRecipe[]>([]);
  const [storage, setStorage] = useState<{ usedBytes: number | null; quotaBytes: number | null }>({ usedBytes: null, quotaBytes: null });
  const [error, setError] = useState<string | null>(null);
  const [packageFile, setPackageFile] = useState<File | null>(null);
  const [packageTarget, setPackageTarget] = useState<SalesforceOrgUi | null>(null);
  const [working, setWorking] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const packageInput = useRef<HTMLInputElement>(null);
  const recipeInput = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    try {
      const [loadedRuns, loadedRecipes, estimate] = await Promise.all([listRuns(), listRecipes(), getStorageEstimate()]);
      setRuns(loadedRuns);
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
      await saveRecipe(normalizeRecipe(JSON.parse(await file.text())));
    });
  }

  return (
    <div className="slds-p-around_medium" data-testid="migration-home">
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
                label="Org to load the package into"
                hideLabel={false}
                isRequired
                placeholder="Select an org"
                onSelected={setPackageTarget}
              />
            </div>
            <div className="slds-col">
              <button
                className="slds-button slds-button_brand"
                disabled={!packageTarget || working || !canWrite}
                title={canWrite ? undefined : writeDeniedReason}
                onClick={() => packageTarget && handle(() => onLoadPackage(packageFile, packageTarget))}
              >
                Read the package
              </button>
              <button className="slds-button slds-button_neutral" disabled={working} onClick={() => setPackageFile(null)}>
                Cancel
              </button>
            </div>
          </Grid>
        </div>
      )}

      {loaded && runs.length === 0 && !packageFile && (
        <EmptyState
          headline="No migrations yet"
          subHeading="Copy records, and the records related to them, from one org to another."
          illustration={<OpenRoadIllustration />}
        />
      )}
      {runs.length > 0 && <h3 className="slds-text-heading_small">Migrations on this device</h3>}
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
              <th scope="col">Last change</th>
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
                <td>{describeRun(run)}</td>
                <td className="slds-text-align_right">{sumCounts(run.counts).toLocaleString()}</td>
                <td>{new Date(run.updatedAt).toLocaleString()}</td>
                <td className="slds-text-align_right">
                  <ConfirmDeleteButton
                    itemName={run.name}
                    title={`Delete ${run.name} and its records from this device`}
                    disabled={working}
                    onDelete={() => handle(() => deleteRun(run.id))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {runs.length > 0 && (
        <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
          Stored on this device only. Using {formatBytes(storage.usedBytes)} of {formatBytes(storage.quotaBytes)}.
        </p>
      )}

      {recipes.length > 0 && <h3 className="slds-text-heading_small slds-m-top_medium">Saved recipes</h3>}
      {recipes.length > 0 && (
        <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small" data-testid="migration-recipes-table">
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
        <button
          className="slds-button slds-button_neutral"
          disabled={!canWrite}
          title={canWrite ? undefined : writeDeniedReason}
          onClick={() => packageInput.current?.click()}
        >
          Load a package
        </button>
        <button
          className="slds-button slds-button_brand"
          disabled={!canWrite}
          title={canWrite ? undefined : writeDeniedReason}
          onClick={() => onNew()}
        >
          New migration
        </button>
      </HeaderActionsPortal>
    </div>
  );
};
