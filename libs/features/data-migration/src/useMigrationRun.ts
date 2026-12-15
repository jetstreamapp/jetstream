import type { DescribeMap, LedgerRun, MigrationRecipe, ProgressEvent, RecordState, ReferenceState } from '@jetstream/data-migration-engine';
import { MigrationController, MigrationPausedError } from '@jetstream/data-migration-engine';
import { logger } from '@jetstream/shared/client-logger';
import { clearCacheForOrg } from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { applicationCookieState, salesforceOrgsState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useRef, useState } from 'react';
import { JetstreamOrgClient } from './data/jetstream-org-client';
import { getRunSummary, idMapStore, openRun, patchRunSummary, type MigrationRunSummary } from './data/migration-registry';
import type { MigrationRunDb } from './data/migration-run-db';
import { withRunLock } from './data/run-lock';

export const PACKAGE_META_CHUNK = '_package-meta';

export interface PackageMeta {
  sourceDescribes: DescribeMap;
  keyPrefixes: Record<string, string>;
}

export type RecordCounts = Record<string, Partial<Record<RecordState, number>>>;
export type ReferenceCounts = Record<string, Partial<Record<ReferenceState, number>>>;

export interface MigrationRunState {
  loading: boolean;
  /** Set when the run cannot be opened at all (deleted, or one of its orgs is no longer connected) */
  openError: string | null;
  summary: MigrationRunSummary | null;
  controller: MigrationController | null;
  db: MigrationRunDb | null;
  run: LedgerRun | null;
  records: RecordCounts;
  references: ReferenceCounts;
  sourceOrg: SalesforceOrgUi | null;
  targetOrg: SalesforceOrgUi | null;
  /** What is running right now, if anything */
  busy: string | null;
  progress: ProgressEvent | null;
  /** The last stage that stopped with an error. A pause is not an error. */
  error: string | null;
  /** Bumped whenever the ledger changed, so grids know to reload */
  revision: number;
}

const INITIAL_STATE: MigrationRunState = {
  loading: true,
  openError: null,
  summary: null,
  controller: null,
  db: null,
  run: null,
  records: {},
  references: {},
  sourceOrg: null,
  targetOrg: null,
  busy: null,
  progress: null,
  error: null,
  revision: 0,
};

const PROGRESS_INTERVAL_MS = 400;

/** The browser refuses to store more once the device, or the share of it the browser allows, is full */
function describeStageError(ex: unknown) {
  const { name, inner } = (ex ?? {}) as { name?: string; inner?: { name?: string } };
  if (name === 'QuotaExceededError' || inner?.name === 'QuotaExceededError') {
    return 'This device ran out of storage space for the migration. Free up disk space or delete migrations you no longer need, then continue. Records already read are kept.';
  }
  return getErrorMessage(ex);
}
const COUNT_REFRESH_INTERVAL_MS = 3000;

/**
 * Opens one migration run and exposes its engine controller to the UI. Every stage goes through `runStage`, which
 * holds a cross-tab lock so the same run is never driven from two tabs at once.
 */
export function useMigrationRun(runId: string) {
  const orgs = useAtomValue(salesforceOrgsState);
  const { defaultApiVersion } = useAtomValue(applicationCookieState);
  const [state, setState] = useState<MigrationRunState>(INITIAL_STATE);
  const controllerRef = useRef<MigrationController | null>(null);
  const dbRef = useRef<MigrationRunDb | null>(null);
  const recipeUpdatesRef = useRef<Promise<void>>(Promise.resolve());
  /** The revision of the stored recipe the controller was built from. Another tab saving settings moves the stored one on. */
  const recipeRevisionRef = useRef(0);
  /** The stage that is running, so the database is not closed underneath it when the screen is left */
  const stageRef = useRef<Promise<unknown> | null>(null);
  const lastProgressAt = useRef(0);
  const lastCountsAt = useRef(0);
  const orgsRef = useRef(orgs);
  orgsRef.current = orgs;
  /**
   * One client per org for as long as the migration is open. Changing a setting rebuilds the controller, and a new
   * client each time would describe every object again and make every dropdown and checkbox wait on the org.
   */
  const clientsRef = useRef(new Map<string, JetstreamOrgClient>());

  const refresh = useCallback(async () => {
    const controller = controllerRef.current;
    if (!controller) {
      return;
    }
    const { run, records, references } = await controller.summary();
    const counts: Partial<Record<RecordState, number>> = {};
    Object.values(records).forEach((byState) => {
      (Object.entries(byState) as [RecordState, number][]).forEach(([recordState, count]) => {
        counts[recordState] = (counts[recordState] ?? 0) + count;
      });
    });
    await patchRunSummary(runId, { name: run.name, phase: run.phase, status: run.status, counts });
    setState((prior) => ({ ...prior, run, records, references, revision: prior.revision + 1 }));
  }, [runId]);

  const buildController = useCallback(
    async (db: MigrationRunDb, summary: MigrationRunSummary, recipe: MigrationRecipe) => {
      const findOrg = (uniqueId: string | null) => orgsRef.current.find((org) => org.uniqueId === uniqueId) ?? null;
      const sourceOrg = findOrg(summary.sourceOrgUniqueId);
      const targetOrg = findOrg(summary.targetOrgUniqueId);
      if (!targetOrg) {
        throw new Error(`The target org (${summary.targetOrgLabel}) is no longer connected. Connect it again to continue this migration.`);
      }
      if (summary.sourceOrgUniqueId && !sourceOrg) {
        // Without it the run would be treated as a package, with nothing known about the source objects
        throw new Error(`The source org (${summary.sourceOrgLabel}) is no longer connected. Connect it again to continue this migration.`);
      }
      let packageMeta: PackageMeta | null = null;
      if (!summary.sourceOrgUniqueId) {
        [packageMeta] = (await db.readChunk('ids', PACKAGE_META_CHUNK, 0)) as PackageMeta[];
      }
      const getClient = (org: SalesforceOrgUi) => {
        const key = `${org.uniqueId}:${defaultApiVersion}`;
        const client = clientsRef.current.get(key) ?? new JetstreamOrgClient(org, defaultApiVersion);
        clientsRef.current.set(key, client);
        return client;
      };
      const controller = await MigrationController.create({
        recipe,
        source: sourceOrg ? getClient(sourceOrg) : null,
        target: getClient(targetOrg),
        ledger: db,
        staging: db,
        idMap: idMapStore,
        sourceDescribes: packageMeta?.sourceDescribes,
        keyPrefixes: packageMeta?.keyPrefixes,
        logger: {
          info: (message, data) => logger.info(`[MIGRATION] ${message}`, data),
          warn: (message, data) => logger.warn(`[MIGRATION] ${message}`, data),
        },
        onProgress: (event) => {
          const now = Date.now();
          if (now - lastProgressAt.current >= PROGRESS_INTERVAL_MS) {
            lastProgressAt.current = now;
            setState((prior) => ({ ...prior, progress: event }));
          }
          if (now - lastCountsAt.current >= COUNT_REFRESH_INTERVAL_MS) {
            lastCountsAt.current = now;
            refresh().catch(() => undefined);
          }
        },
      });
      return { controller, sourceOrg, targetOrg };
    },
    [defaultApiVersion, refresh],
  );

  useEffect(() => {
    let cancelled = false;
    setState(INITIAL_STATE);
    (async () => {
      const summary = await getRunSummary(runId);
      if (cancelled) {
        return;
      }
      if (!summary) {
        throw new Error('This migration no longer exists on this device.');
      }
      const db = openRun(runId);
      // Nothing is shared with the rest of the hook until the run is open and this effect is still the current one
      const opened = await (async () => {
        const run = await db.getRun();
        return { run, ...(await buildController(db, summary, run.recipe)) };
      })().catch((ex) => {
        db.close();
        throw ex;
      });
      if (cancelled) {
        db.close();
        return;
      }
      const { run, controller, sourceOrg, targetOrg } = opened;
      dbRef.current = db;
      controllerRef.current = controller;
      recipeRevisionRef.current = run.recipeRevision ?? 0;
      setState((prior) => ({ ...prior, loading: false, summary, db, controller, sourceOrg, targetOrg, run }));
      await refresh();
    })().catch((ex) => {
      if (!cancelled) {
        setState((prior) => ({ ...prior, loading: false, openError: getErrorMessage(ex) }));
      }
    });
    return () => {
      cancelled = true;
      const db = dbRef.current;
      controllerRef.current?.pause();
      controllerRef.current = null;
      dbRef.current = null;
      // A paused stage still has to write where it stopped, so the database stays open until it has
      if (stageRef.current) {
        stageRef.current.finally(() => db?.close());
      } else {
        db?.close();
      }
    };
  }, [runId, buildController, refresh]);

  /** Runs one engine stage. Resolves to true when it finished, false when it paused or failed. */
  const runStage = useCallback(
    async (label: string, stage: (controller: MigrationController) => Promise<unknown>): Promise<boolean> => {
      const controller = controllerRef.current;
      const db = dbRef.current;
      if (!controller || !db || controller.isRunning) {
        return false;
      }
      setState((prior) => ({ ...prior, busy: label, error: null, progress: null }));
      let finished = false;
      const execute = async () => {
        try {
          // The lock is held from here on, so the recipe cannot change any more. If another tab saved settings
          // after this one built its plan, running would write records under a plan the stored recipe no longer
          // describes, so the new settings are loaded and shown instead and the user starts again.
          const stored = await db.getRun();
          if ((stored.recipeRevision ?? 0) !== recipeRevisionRef.current) {
            const summary = await getRunSummary(runId);
            if (summary && dbRef.current === db) {
              const rebuilt = await buildController(db, summary, stored.recipe);
              controllerRef.current = rebuilt.controller;
              recipeRevisionRef.current = stored.recipeRevision ?? 0;
              setState((prior) => ({ ...prior, controller: rebuilt.controller }));
            }
            setState((prior) => ({
              ...prior,
              error:
                'The settings of this migration were changed in another tab or window. They have been loaded here: check them, then start again.',
            }));
            return;
          }
          await stage(controller);
          finished = true;
        } catch (ex) {
          if (!(ex instanceof MigrationPausedError)) {
            logger.warn('[MIGRATION] Stage failed', getErrorMessage(ex));
            setState((prior) => ({ ...prior, error: describeStageError(ex) }));
          }
        }
      };
      const running = withRunLock(runId, execute).then(({ acquired }) => {
        if (!acquired) {
          setState((prior) => ({ ...prior, error: 'This migration is running in another tab or window.' }));
        }
      });
      stageRef.current = running;
      try {
        await running;
      } finally {
        if (stageRef.current === running) {
          stageRef.current = null;
        }
      }
      await refresh().catch(() => undefined);
      setState((prior) => ({ ...prior, busy: null, progress: null }));
      return finished;
    },
    [buildController, refresh, runId],
  );

  const pause = useCallback(() => controllerRef.current?.pause(), []);

  /**
   * Settings changes produce a new plan, so the controller is rebuilt around the same ledger. Updates are applied one
   * after the other, and one given as a function gets the recipe the update before it produced: two changes made in
   * quick succession would otherwise both start from the same recipe and the second would undo the first. The save
   * takes the same lock a stage holds, and starts from the stored recipe rather than this tab's copy, so settings
   * never change under a stage running in another tab and a change made there is not undone from here.
   */
  const updateRecipe = useCallback(
    (change: MigrationRecipe | ((current: MigrationRecipe) => MigrationRecipe)): Promise<void> => {
      const apply = async () => {
        const db = dbRef.current;
        const summary = await getRunSummary(runId);
        if (!db || !summary || controllerRef.current?.isRunning) {
          return;
        }
        try {
          const outcome = await withRunLock(runId, async () => {
            const run = await db.updateRecipe(typeof change === 'function' ? change : () => change);
            const { controller } = await buildController(db, summary, run.recipe);
            if (dbRef.current !== db) {
              return;
            }
            controllerRef.current = controller;
            recipeRevisionRef.current = run.recipeRevision ?? 0;
            setState((prior) => ({ ...prior, controller, error: null }));
          });
          if (!outcome.acquired) {
            setState((prior) => ({
              ...prior,
              error: 'This migration is running in another tab or window, so its settings were not changed.',
            }));
            return;
          }
          await refresh();
        } catch (ex) {
          setState((prior) => ({ ...prior, error: getErrorMessage(ex) }));
        }
      };
      const queued = recipeUpdatesRef.current.then(apply);
      // A failed update must not stop the ones queued behind it
      recipeUpdatesRef.current = queued.catch(() => undefined);
      return queued;
    },
    [buildController, refresh, runId],
  );

  /** Forgets what is known about both orgs' objects and fields and reads them again, for a field or object added since */
  const reloadMetadata = useCallback(async () => {
    const db = dbRef.current;
    const summary = await getRunSummary(runId);
    const recipe = controllerRef.current?.recipe;
    if (!db || !summary || !recipe || controllerRef.current?.isRunning) {
      return;
    }
    setState((prior) => ({ ...prior, busy: 'Reading objects and fields again', error: null, progress: null }));
    try {
      const orgIds = [summary.sourceOrgUniqueId, summary.targetOrgUniqueId];
      await Promise.all(orgsRef.current.filter(({ uniqueId }) => orgIds.includes(uniqueId)).map((org) => clearCacheForOrg(org)));
      clientsRef.current.clear();
      const { controller } = await buildController(db, summary, recipe);
      if (dbRef.current !== db) {
        return;
      }
      controllerRef.current = controller;
      setState((prior) => ({ ...prior, controller }));
      await refresh();
    } catch (ex) {
      setState((prior) => ({ ...prior, error: getErrorMessage(ex) }));
    } finally {
      setState((prior) => ({ ...prior, busy: null }));
    }
  }, [buildController, refresh, runId]);

  return { ...state, runStage, pause, refresh, updateRecipe, reloadMetadata };
}

export type MigrationRunHandle = ReturnType<typeof useMigrationRun>;
