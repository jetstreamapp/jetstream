import type { MigrationRecipe, OrgClient, PlanProblem, PreflightIssue, ScopeNode } from '@jetstream/data-migration-engine';
import { checkMigration, countScopeNode, flattenScope } from '@jetstream/data-migration-engine';
import { useDebounce } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { useEffect, useState } from 'react';

/** Counting and checking wait until the choices have been left alone for this long */
const CHECK_DELAY_MS = 900;

/** `unknown` can only be counted while the records are read */
export type CountState = number | 'loading' | 'unknown';

const NO_COUNTS: { key: string | null; counts: Record<string, CountState>; error: string | null } = { key: null, counts: {}, error: null };

/** Counts the records of every selected object once the choices settle. A count that is out of date is not returned. */
export function useScopeCounts(client: OrgClient | null, roots: ScopeNode[] | null, sourceKey: string) {
  const [state, setState] = useState(NO_COUNTS);
  const scopeKey = client && roots ? JSON.stringify([sourceKey, roots]) : null;
  const settledScopeKey = useDebounce(scopeKey, CHECK_DELAY_MS);

  useEffect(() => {
    if (!client || !settledScopeKey || settledScopeKey !== scopeKey) {
      return;
    }
    let cancelled = false;
    (async () => {
      const [, settledRoots] = JSON.parse(settledScopeKey) as [string, ScopeNode[]];
      const nodes = flattenScope(settledRoots);
      setState({
        key: settledScopeKey,
        counts: Object.fromEntries(nodes.map(({ node }) => [node.id, 'loading' as const])),
        error: null,
      });
      for (const { node, parent } of nodes) {
        let count: CountState = 'unknown';
        let error: string | null = null;
        try {
          count = (await countScopeNode(client, node, parent)) ?? 'unknown';
        } catch (ex) {
          error = `${node.sobject} records could not be counted: ${getErrorMessage(ex)}`;
        }
        if (cancelled) {
          return;
        }
        setState((prior) => ({ ...prior, counts: { ...prior.counts, [node.id]: count }, error: error ?? prior.error }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [settledScopeKey, scopeKey, client]);

  return state.key === scopeKey ? state : NO_COUNTS;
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
      .then(({ problems, issues }) => !cancelled && setResult({ key: settledCheckKey, check: { status: 'done', problems, issues } }))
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
