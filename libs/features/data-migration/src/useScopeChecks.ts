import type {
  MigrationRecipe,
  OrgClient,
  OrgLineage,
  PlanProblem,
  PreflightIssue,
  RelatedOption,
  ScopeCounter,
  ScopeCounts,
  ScopeNode,
  ScopeNodeCount,
  ScopeTotal,
} from '@jetstream/data-migration-engine';
import { checkLineage, checkMigration, flattenScope, getScopeNodeId } from '@jetstream/data-migration-engine';
import { useDebounce } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { useEffect, useState } from 'react';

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
export function useScopeCounts(counter: ScopeCounter | null, roots: ScopeNode[] | null, sourceKey: string, maxRecords: number) {
  const [state, setState] = useState(NO_COUNTS);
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

/** A relation that could be added to a node. The path is the node with the nodes above it, starting at its root. */
export interface RelationToCount {
  path: ScopeNode[];
  relation: Pick<RelatedOption, 'kind' | 'sobject' | 'field'>;
  /** When it is added with a filter or a limit */
  via?: ScopeNode['via'];
}

/** The same records are meant for as long as nothing changes above the relation */
const getRelationKey = ({ path, relation: { kind, sobject, field }, via = { kind, field } }: RelationToCount) =>
  JSON.stringify([path.map((node) => [node.sobject, node.via]), sobject, via]);

/**
 * Counts relations that are not selected, one node after the other. `isReady` is false while the selection itself is
 * being counted, which comes first. A change of the selection cancels what is no longer asked for, and what was counted
 * for the same records is kept.
 */
export function useRelationCounts(counter: ScopeCounter | null, relations: RelationToCount[], isReady: boolean) {
  const [state, setState] = useState<{ counter: ScopeCounter | null; counts: Record<string, ScopeNodeCount> }>({ counter, counts: {} });
  const counts = state.counter === counter ? state.counts : {};
  /** Bumped to count again what was forgotten */
  const [attempt, setAttempt] = useState(0);
  const relationsKey = JSON.stringify(relations.map(getRelationKey));

  useEffect(() => {
    const missing = relations.filter((relation) => !counts[getRelationKey(relation)]);
    if (!counter || !isReady || !missing.length) {
      return;
    }
    const abort = new AbortController();
    const byNode = new Map<string, RelationToCount[]>();
    missing.forEach((relation) => {
      const nodeId = relation.path[relation.path.length - 1].id;
      byNode.set(nodeId, [...(byNode.get(nodeId) ?? []), relation]);
    });
    const countAll = async () => {
      for (const nodeRelations of byNode.values()) {
        const [{ path }] = nodeRelations;
        await counter.countRelated(
          path,
          nodeRelations.map(({ relation: { kind, sobject, field }, via }) => ({ kind, sobject, field, via })),
          {
            signal: abort.signal,
            onCount: (nodeId, count) => {
              const counted = nodeRelations.find(
                ({ relation: { kind, sobject, field } }) => getScopeNodeId(path[path.length - 1].id, kind, sobject, field) === nodeId,
              );
              if (counted && !abort.signal.aborted) {
                setState((prior) => ({
                  counter,
                  counts: { ...(prior.counter === counter ? prior.counts : {}), [getRelationKey(counted)]: count },
                }));
              }
            },
          },
        );
      }
    };
    // A count that fails is part of the result, so this is a count that was cancelled
    countAll().catch(() => undefined);
    return () => abort.abort();
    // The key stands for the relations. A count that arrives is no reason to start again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [counter, relationsKey, isReady, attempt]);

  return {
    getCount: (relation: RelationToCount): ScopeNodeCount | undefined => counts[getRelationKey(relation)],
    countAgain: (relation: RelationToCount) => {
      setState((prior) => {
        const { [getRelationKey(relation)]: _failed, ...others } = prior.counts;
        return { ...prior, counts: others };
      });
      setAttempt((current) => current + 1);
    },
  };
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
