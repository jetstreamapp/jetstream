import type {
  MigrationRecipe,
  OrgClient,
  OrgLineage,
  PlanProblem,
  PreflightIssue,
  ScopeCounts,
  ScopeNode,
  ScopeNodeCount,
  ScopeTotal,
} from '@jetstream/data-migration-engine';
import { ScopeCounter, checkLineage, checkMigration, flattenScope } from '@jetstream/data-migration-engine';
import { useDebounce } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { useEffect, useMemo, useState } from 'react';

/** Counting and checking wait until the choices have been left alone for this long */
const CHECK_DELAY_MS = 900;

export type CountState = ScopeNodeCount | 'loading';

interface ScopeCountState {
  key: string | null;
  counts: Record<string, CountState>;
  /** What is known so far. Null before the first object is counted. */
  total: ScopeTotal | null;
  isCounting: boolean;
}

const NO_COUNTS: ScopeCountState = { key: null, counts: {}, total: null, isCounting: false };

/**
 * Counts the records of every selected object once the choices settle. A count that is out of date is not returned.
 * What did not change since the last count is not counted again, and nothing more is once `maxRecords` is exceeded.
 */
export function useScopeCounts(client: OrgClient | null, roots: ScopeNode[] | null, sourceKey: string, maxRecords: number) {
  const [state, setState] = useState(NO_COUNTS);
  const counter = useMemo(() => (client ? new ScopeCounter(client) : null), [client]);
  const scopeKey = counter && roots ? JSON.stringify([sourceKey, roots]) : null;
  const settledScopeKey = useDebounce(scopeKey, CHECK_DELAY_MS);

  useEffect(() => {
    if (!counter || !settledScopeKey || settledScopeKey !== scopeKey) {
      return;
    }
    const abort = new AbortController();
    const [, settledRoots] = JSON.parse(settledScopeKey) as [string, ScopeNode[]];
    const loading = Object.fromEntries(flattenScope(settledRoots).map(({ node }) => [node.id, 'loading' as const]));
    const show = ({ counts, total }: ScopeCounts, isCounting: boolean) => {
      if (!abort.signal.aborted) {
        setState({ key: settledScopeKey, counts: { ...loading, ...counts }, total, isCounting });
      }
    };
    setState({ key: settledScopeKey, counts: loading, total: null, isCounting: true });
    counter
      .countScope(settledRoots, { signal: abort.signal, stopAbove: maxRecords, onProgress: (progress) => show(progress, true) })
      .then((result) => show(result, false))
      // A count that fails is part of the result, so this is a count that was cancelled
      .catch(() => undefined);
    return () => abort.abort();
  }, [settledScopeKey, scopeKey, counter, maxRecords]);

  // Waiting for the choices to settle is part of counting for whoever looks at the screen
  return state.key === scopeKey ? state : { ...NO_COUNTS, isCounting: scopeKey !== null };
}

/** What the two orgs are to each other. Null until they answered, or while one is not chosen. */
export function useOrgLineage(source: OrgClient | null, target: OrgClient | null): OrgLineage | null {
  const [result, setResult] = useState<{ source: OrgClient; target: OrgClient; lineage: OrgLineage } | null>(null);
  useEffect(() => {
    if (!source || !target) {
      return;
    }
    let cancelled = false;
    checkLineage(source, target).then((lineage) => !cancelled && setResult({ source, target, lineage }));
    return () => {
      cancelled = true;
    };
  }, [source, target]);
  return result && result.source === source && result.target === target ? result.lineage : null;
}

export type TargetCheck =
  | { status: 'checking' }
  | { status: 'failed'; message: string }
  | { status: 'done'; problems: PlanProblem[]; issues: PreflightIssue[] };

/**
 * Compares the selection with the target org before anything is read, so a missing object or a required field is not
 * found out later. Null while there is nothing to check.
 */
export function useTargetCheck(
  recipe: MigrationRecipe | null,
  source: OrgClient | null,
  target: OrgClient | null,
  orgsKey: string,
): TargetCheck | null {
  const [result, setResult] = useState<{ key: string; check: TargetCheck } | null>(null);
  // The name does not change what is found
  const checkKey = recipe && source && target ? JSON.stringify([orgsKey, { ...recipe, name: '' }]) : null;
  const settledCheckKey = useDebounce(checkKey, CHECK_DELAY_MS);

  useEffect(() => {
    if (!settledCheckKey || settledCheckKey !== checkKey || !recipe || !source || !target) {
      return;
    }
    let cancelled = false;
    checkMigration(recipe, source, target)
      .then(({ problems, issues }) => {
        if (!cancelled) {
          // How records are matched is asked for on the page itself
          const others = problems.filter(({ code }) => code !== 'MATCH_KEY_MISSING');
          setResult({ key: settledCheckKey, check: { status: 'done', problems: others, issues } });
        }
      })
      .catch((ex) => !cancelled && setResult({ key: settledCheckKey, check: { status: 'failed', message: getErrorMessage(ex) } }));
    return () => {
      cancelled = true;
    };
    // The key stands for the recipe
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settledCheckKey, checkKey, source, target]);

  if (!checkKey) {
    return null;
  }
  return result?.key === checkKey ? result.check : { status: 'checking' };
}
