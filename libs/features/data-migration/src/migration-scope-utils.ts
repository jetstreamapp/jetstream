import type { MigrationRecipe, ObjectSettings, ScopeNode } from '@jetstream/data-migration-engine';
import { flattenScope, getScopeObjects } from '@jetstream/data-migration-engine';
import { isValidWhereClause } from '@jetstream/ui-core';

const ROOT_ID = 'root';

export type RootVia = Extract<ScopeNode['via'], { kind: 'root' }>;

export function updateNode(node: ScopeNode, nodeId: string, change: (node: ScopeNode) => ScopeNode): ScopeNode {
  if (node.id === nodeId) {
    return change(node);
  }
  return { ...node, children: node.children.map((child) => updateNode(child, nodeId, change)) };
}

export function removeNode(node: ScopeNode, nodeId: string): ScopeNode {
  return { ...node, children: node.children.filter((child) => child.id !== nodeId).map((child) => removeNode(child, nodeId)) };
}

export function getNewRootId(roots: ScopeNode[]) {
  const used = new Set(roots.map(({ id }) => id));
  let id = ROOT_ID;
  for (let i = 2; used.has(id); i++) {
    id = `${ROOT_ID}-${i}`;
  }
  return id;
}

/** Whatever was typed is kept in the draft, valid or not, so a wrong limit is never read as "no limit" */
export function isValidLimit(limit: number | undefined) {
  return limit === undefined || (Number.isInteger(limit) && limit > 0);
}

/** The first thing that keeps the selected records from being read, or null */
export function getScopeProblem(roots: ScopeNode[]): string | null {
  if (!roots.length) {
    return 'Select an object';
  }
  for (const {
    node: { sobject, via },
  } of flattenScope(roots)) {
    if (via.kind === 'parent') {
      continue;
    }
    // An empty list of Ids would read every record of the object, so it counts as not filled in
    if (via.kind === 'root' && via.ids) {
      if (!via.ids.length) {
        return `Enter the record Ids for ${sobject}`;
      }
      continue;
    }
    if (via.where && !isValidWhereClause(via.where)) {
      return `Fix the filter for ${sobject}`;
    }
    if (!isValidLimit(via.kind === 'root' ? via.limit : via.limitPerParent)) {
      return `Fix the record limit for ${sobject}`;
    }
  }
  return null;
}

/** Record Ids belong to the org they were copied from */
export function clearRecordIds(roots: ScopeNode[]): ScopeNode[] {
  return roots.map((root) => (root.via.kind === 'root' && root.via.ids ? { ...root, via: { ...root.via, ids: [] } } : root));
}

export function hasRecordIds(roots: ScopeNode[]) {
  return roots.some(({ via }) => via.kind === 'root' && !!via.ids?.length);
}

export function getDefaultName(roots: ScopeNode[], targetLabel: string) {
  return `${roots.map(({ sobject }) => sobject).join(', ')} to ${targetLabel}`;
}

const HISTORY_SETTINGS = { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }] } satisfies Partial<ObjectSettings>;

function usesHistory({ matchKeys }: Partial<ObjectSettings> = {}) {
  return !!matchKeys?.some(({ kind }) => kind === 'previousRun');
}

/** What the "previously migrated" option sets, as opposed to an action the user chose for the object */
function isHistoryDefault({ writeMode, matchKeys }: Partial<ObjectSettings> = {}) {
  return writeMode === 'upsert' && matchKeys?.length === 1 && matchKeys[0].kind === 'previousRun';
}

export function hasHistoryDefault(recipe: MigrationRecipe) {
  return getScopeObjects(recipe).some((sobject) => isHistoryDefault(recipe.objects[sobject]));
}

/** Matches previously migrated records of every object that has no action of its own */
export function addHistoryDefaults(recipe: MigrationRecipe): MigrationRecipe {
  const objects = { ...recipe.objects };
  getScopeObjects(recipe)
    .filter((sobject) => !objects[sobject]?.writeMode)
    .forEach((sobject) => (objects[sobject] = { ...objects[sobject], ...HISTORY_SETTINGS }));
  return { ...recipe, objects };
}

/** Puts the objects the option had set back to the default action */
export function removeHistoryDefaults(recipe: MigrationRecipe): MigrationRecipe {
  return {
    ...recipe,
    objects: Object.fromEntries(
      Object.entries(recipe.objects).map(([sobject, settings]) => {
        if (!isHistoryDefault(settings)) {
          return [sobject, settings];
        }
        const { writeMode: _writeMode, matchKeys: _matchKeys, ...others } = settings;
        return [sobject, others];
      }),
    ),
  };
}

/** Objects whose own action does the opposite of what the "previously migrated" option says */
export function getHistoryExceptions(recipe: MigrationRecipe, useHistory: boolean): string[] {
  return getScopeObjects(recipe).filter((sobject) => {
    const settings = recipe.objects[sobject];
    return !!settings?.writeMode && !isHistoryDefault(settings) && usesHistory(settings) !== useHistory;
  });
}
