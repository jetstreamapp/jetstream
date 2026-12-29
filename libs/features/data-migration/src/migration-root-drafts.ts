import type { ScopeNode } from '@jetstream/data-migration-engine';
import { cleanWhere } from '@jetstream/data-migration-engine';
import type { RootVia } from './migration-scope-utils';
import { parseRecordIds } from './migration-ui-utils';

/** What was entered for a starting object, next to the part of it that is in use */
export interface RootDraft {
  /** Org -> the record Ids as entered for it. Record Ids mean nothing in another org. */
  idTexts: Record<string, string>;
  /** The record Ids of a recipe that does not say which org they are from, until they are found in one */
  unverifiedIds?: string;
  /** The filter to go back to while record Ids are shown */
  filter?: Pick<RootVia, 'where' | 'limit'>;
  /** Records were selected by Id at some point, so an empty filter is not taken for "all records" until that is chosen */
  hadIds: boolean;
  isAllConfirmed?: boolean;
  /** Started with the records selected in Query Results */
  isFromQuery?: boolean;
}

export type RootDrafts = Record<string, RootDraft>;

export const EMPTY_ROOT_DRAFT: RootDraft = { idTexts: {}, hadIds: false };

/** `orgId` is the org the record Ids are from, or null when that is not known */
export function getInitialRootDrafts(roots: ScopeNode[], orgId: string | null, isFromQuery = false): RootDrafts {
  return Object.fromEntries(
    roots.flatMap(({ id, via }) => {
      if (via.kind !== 'root' || !via.ids) {
        return [];
      }
      const text = via.ids.join('\n');
      const origin = orgId ? { idTexts: { [orgId]: text } } : { idTexts: {}, unverifiedIds: text };
      return [[id, { ...origin, hadIds: via.ids.length > 0, isFromQuery }]];
    }),
  );
}

/** The record Ids as entered for this org. Those of an unknown org are tried in every org until they are found. */
export function getIdsText({ idTexts, unverifiedIds }: RootDraft, orgId: string) {
  return idTexts[orgId] ?? unverifiedIds ?? '';
}

/** Record Ids that were found in an org belong to it, and are not used in others from then on */
export function assignFoundIds(drafts: RootDrafts, orgId: string, isFound: (rootId: string) => boolean): RootDrafts {
  return Object.fromEntries(
    Object.entries(drafts).map(([rootId, draft]) => {
      if (draft.unverifiedIds === undefined || !isFound(rootId)) {
        return [rootId, draft];
      }
      const { unverifiedIds: _unverifiedIds, ...others } = draft;
      return [rootId, { ...others, idTexts: { ...draft.idTexts, [orgId]: getIdsText(draft, orgId) } }];
    }),
  );
}

/** Changes the record Ids to the ones that were entered for this org. Without any, the list is left to be filled in. */
export function applyRecordIdsOfOrg(roots: ScopeNode[], drafts: RootDrafts, orgId: string): ScopeNode[] {
  return roots.map((root) =>
    root.via.kind === 'root' && root.via.ids
      ? { ...root, via: { ...root.via, ids: parseRecordIds(getIdsText(drafts[root.id] ?? EMPTY_ROOT_DRAFT, orgId)).ids } }
      : root,
  );
}

/** The filter is empty on an object whose records were selected by Id, so "all records" has to be chosen */
export function hasAllRecordsChoice({ via }: ScopeNode, draft: RootDraft | undefined) {
  return !!draft?.hadIds && via.kind === 'root' && !via.ids && !cleanWhere(via.where);
}

/** Keeps a selection by Id from turning into all records of the object without being told */
export function getAllRecordsProblem(roots: ScopeNode[], drafts: RootDrafts): string | null {
  const root = roots.find((item) => hasAllRecordsChoice(item, drafts[item.id]) && !drafts[item.id].isAllConfirmed);
  return root ? `Enter a filter for ${root.sobject}, or select all records` : null;
}
