import { logger } from '@jetstream/shared/client-logger';

/** Other tabs can upgrade the database at the same time, in which case the version to upgrade to has to be read again */
const MAX_UPGRADE_ATTEMPTS = 5;

/**
 * The page's one connection to a database, shared by every store in it.
 *
 * An object store can only be created by upgrading the database to a higher version, which waits for all other
 * connections to close. Two stores with a connection each could block each other, so there is only one connection and
 * requests for it are handled one at a time. Connections in other tabs, including tabs that still run localforage, close
 * themselves on `versionchange` and reconnect when they are next used, as does this one.
 */
class SharedIndexedDbConnection {
  private db: IDBDatabase | null = null;
  private pendingRequest: Promise<unknown> = Promise.resolve();

  constructor(private readonly dbName: string) {}

  /** Get an open database that has the object store, creating either one if needed */
  getDatabase(storeName: string): Promise<IDBDatabase> {
    const request = this.pendingRequest.then(() => this.connect(storeName));
    this.pendingRequest = request.catch(() => undefined);
    return request;
  }

  /** Stop using a connection, the next request opens a new one */
  release(db: IDBDatabase): void {
    db.close();
    if (this.db === db) {
      this.db = null;
    }
  }

  private async connect(storeName: string): Promise<IDBDatabase> {
    let db = this.db ?? (await this.open(storeName));
    for (let attempt = 1; !db.objectStoreNames.contains(storeName); attempt++) {
      if (attempt > MAX_UPGRADE_ATTEMPTS) {
        throw new Error(`Unable to create object store in database ${this.dbName}`);
      }
      const nextVersion = db.version + 1;
      this.release(db);
      try {
        db = await this.open(storeName, nextVersion);
      } catch (ex) {
        // Another tab has upgraded the database further in the meantime
        if ((ex as DOMException | null)?.name !== 'VersionError') {
          throw ex;
        }
        db = await this.open(storeName);
      }
    }
    return db;
  }

  /** Without a version this opens whichever version exists, so it never fails because the database is newer */
  private open(storeName: string, version?: number): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, version);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(storeName)) {
          request.result.createObjectStore(storeName);
        }
      };
      // The request stays pending and continues by itself once the other tabs have closed their connection
      request.onblocked = () => logger.warn('[KEY-VALUE-STORE] Waiting for another tab to close the database', this.dbName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        // Another tab wants to upgrade or delete the database, which would wait for as long as this stays open
        db.onversionchange = () => this.release(db);
        // The browser closed it, e.g. because the user cleared the site's data
        db.onclose = () => this.release(db);
        this.db = db;
        resolve(db);
      };
    });
  }
}

const connectionsByDbName = new Map<string, SharedIndexedDbConnection>();

export function getSharedConnection(dbName: string): SharedIndexedDbConnection {
  let connection = connectionsByDbName.get(dbName);
  if (!connection) {
    connection = new SharedIndexedDbConnection(dbName);
    connectionsByDbName.set(dbName, connection);
  }
  return connection;
}
