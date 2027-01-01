import type { DescribeMap } from './plan';
import type {
  CompiledPlan,
  EngineLogger,
  EngineTiming,
  IdMapStore,
  Ledger,
  MigrationRecipe,
  OrgClient,
  OrgInfo,
  ProgressEvent,
  StagingStore,
} from './types';
import { MigrationPausedError } from './types';

/** Everything one stage of a run needs. Built by the controller, passed to the stage functions. */
export interface EngineContext {
  recipe: MigrationRecipe;
  plan: CompiledPlan;
  /** Compiles another version of the settings against the same two orgs */
  compile: (recipe: MigrationRecipe, readFields?: Record<string, string[]>) => CompiledPlan;
  /** Null when a package is loaded without its source org connected */
  source: OrgClient | null;
  target: OrgClient;
  sourceInfo: OrgInfo | null;
  targetInfo: OrgInfo;
  sourceDescribes: DescribeMap;
  targetDescribes: DescribeMap;
  staging: StagingStore;
  ledger: Ledger;
  idMap: IdMapStore | null;
  /** The org the records came from, also when they arrived in a package. Null when that is not known. */
  sourceOrgId: string | null;
  /** Nobody is there to ask: see `MigrationControllerOptions` */
  insertsUnknownRecords?: boolean;
  timing: EngineTiming;
  logger: EngineLogger;
  signal: AbortSignal;
  progress: (event: Omit<ProgressEvent, 'phase'>) => void;
}

/** Called between units of work so that pause and cancel take effect at a safe point */
export function checkpoint(context: Pick<EngineContext, 'signal'>) {
  if (context.signal.aborted) {
    throw new MigrationPausedError();
  }
}

export const DEFAULT_TIMING: EngineTiming = {
  lostRequestMs: 10 * 60 * 1000,
  lostRequestPollMs: 15_000,
  retryDelayMs: 1000,
  bulkPollMs: 2000,
  bulkTimeoutMs: 60 * 60 * 1000,
};

/** Waits, or stops waiting as soon as the user pauses */
export async function pausableSleep(context: Pick<EngineContext, 'signal'>, milliseconds: number) {
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      context.signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    context.signal.addEventListener('abort', finish);
    if (context.signal.aborted) {
      finish();
    }
  });
  checkpoint(context);
}

/** The fields among these that the target object has. Not every object has a modified date. */
export function pickTargetFields(context: Pick<EngineContext, 'targetDescribes'>, sobject: string, fieldNames: string[]) {
  const describe = context.targetDescribes[sobject];
  return describe ? fieldNames.filter((fieldName) => describe.fields.some(({ name }) => name === fieldName)) : fieldNames;
}

export const NOOP_LOGGER: EngineLogger = { info: () => undefined, warn: () => undefined };

/** Describes are needed for objects outside the plan too (referenced objects), so they are fetched on demand */
export async function getDescribe(context: EngineContext, side: 'source' | 'target', sobject: string) {
  const cache = side === 'source' ? context.sourceDescribes : context.targetDescribes;
  if (cache[sobject]) {
    return cache[sobject];
  }
  const client = side === 'source' ? context.source : context.target;
  if (!client) {
    return null;
  }
  try {
    cache[sobject] = await client.describe(sobject);
    return cache[sobject];
  } catch {
    return null;
  }
}
