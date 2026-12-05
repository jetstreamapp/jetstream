import type { DescribeMap } from './plan';
import type {
  CompiledPlan,
  EngineLogger,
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
