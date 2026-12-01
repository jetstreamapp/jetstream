import { DataHistoryItem, QueryHistoryItem } from '@jetstream/types';
import { saveQueryHistoryObject } from './query-history-object.db';
import { createSyncCaptureMiddleware, dataSync } from './sync';
import type { DexieDb } from './ui-db';

/**
 * Table hooks applied to the active per-user database, passed to `createDexieInstance`.
 *
 * These live here rather than in `ui-db.ts` so that module stays free of feature-module imports
 * (it is the base every `*.db.ts` module imports from), and rather than as module-level side
 * effects — the database is now created per user, so hooks must be registered per instance.
 */
export function registerDbHooks(db: DexieDb) {
  /**
   * Queue every local change to a syncable table for history sync. Registered even when sync is off,
   * so nothing is missed if the user turns it on later.
   */
  db.use(createSyncCaptureMiddleware(() => dataSync.notifyLocalChange()));

  /**
   * Boolean fields cannot be indexes, so we store a string version of the same field.
   * Derived from the record as it will be stored, not only when `isFavorite` changes: a `put` that replaces an existing
   * record with a freshly built object (every query run does this) would otherwise drop the field and hide a saved query
   * from every `isFavoriteIdx` lookup.
   */
  db.query_history.hook('updating', function (mods, _primKey, obj) {
    const typedMods = mods as Partial<QueryHistoryItem>;
    const isFavorite = 'isFavorite' in typedMods ? typedMods.isFavorite : obj.isFavorite;
    const isFavoriteIdx = isFavorite ? 'true' : 'false';
    if (obj.isFavoriteIdx === isFavoriteIdx && !('isFavoriteIdx' in typedMods)) {
      return undefined;
    }
    return { ...mods, isFavoriteIdx };
  });

  /**
   * Save object mapping for query history — used on the query history modal to show the list of objects
   */
  db.query_history.hook('creating', function (_, obj) {
    obj.isFavoriteIdx = obj.isFavorite ? 'true' : 'false';
    this.onsuccess = function () {
      // Defer out of the current transaction — writing _query_history_object inline consistently fails.
      // The object being created is already in hand, so use it directly rather than re-reading it by key,
      // and write through the instance the hook was registered on: the active database may have been
      // swapped by the time this runs (logout / account switch).
      setTimeout(() => {
        saveQueryHistoryObject(db, obj);
      });
    };
  });

  /**
   * Boolean fields cannot be indexes, so we store a string version of the same field
   */
  db.data_history.hook('creating', function (_, record) {
    record.pinnedIdx = record.pinned ? 'true' : 'false';
  });

  db.data_history.hook('updating', function (mods) {
    if ('pinned' in mods) {
      return { ...mods, pinnedIdx: (mods as Partial<DataHistoryItem>).pinned ? 'true' : 'false' };
    }
    return undefined;
  });
}
