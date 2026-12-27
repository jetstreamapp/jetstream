/* eslint-disable @typescript-eslint/no-non-null-assertion */
import {
  AppData,
  AppDataSchema,
  DesktopUserPreferences,
  DesktopUserPreferencesSchema,
  JetstreamOrganizationSchema,
  JetstreamOrganizationServer,
  JwtPayload,
  OrgsPersistence,
  OrgsPersistenceSchema,
  SalesforceOrgServer,
  UserProfileUiDesktop,
} from '@jetstream/desktop/types';
import { DEFAULT_FEATURE_FLAGS, SalesforceOrgUi, UserProfileUi } from '@jetstream/types';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto';
import { fromUnixTime } from 'date-fns';
import { app } from 'electron';
import logger from 'electron-log';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { jwtDecode } from 'jwt-decode';
import { basename, join } from 'path';
import writeFileAtomic from 'write-file-atomic';
import { clearOpenableFiles } from '../utils/openable-file-registry';

const userData = app.getPath('userData');
const APP_DATA_FILE = join(userData, 'app-data.json');
const USER_PREFERENCES_FILE = join(userData, 'preferences.json');

/** Magic bytes identifying the portable AES-256-GCM encryption format */
const JSEK_MAGIC = Buffer.from('JSEK');

/**
 * Restrictive file mode (owner read/write only) for the credential-bearing files:
 * app-data.json (holds the Jetstream session JWT) and the per-user org files (which hold the
 * AES-GCM-encrypted Salesforce tokens). Defends against other local accounts and loosely-permissioned
 * roaming/VDI profile shares reading these files. POSIX only — Node largely ignores mode bits
 * on Windows, where NTFS ACLs govern access. Applied on every atomic write, so pre-existing
 * world-readable files are tightened on the next write.
 */
const SECURE_FILE_MODE = 0o600;

let APP_DATA: AppData;
let SALESFORCE_ORGS: SalesforceOrgServer[] | undefined;
let JETSTREAM_ORGS: JetstreamOrganizationServer[] | undefined;
let USER_PREFERENCES: DesktopUserPreferences;

/**
 * Org storage bound to the signed-in user: the file their orgs live in, and the portable
 * encryption key derived from their user id. Held in memory only, never persisted to disk.
 */
interface OrgSession {
  id: string;
  path: string;
  key: Buffer;
}

/** Null while logged out, which blocks every org read and write. */
let ORG_SESSION: OrgSession | null = null;

/**
 * Org data lives in a per-user file so that signing in with a second account on a shared
 * machine cannot destroy the first account's orgs. The encryption key is derived from the
 * user id server-side, so a single shared file makes "another user's data" indistinguishable
 * from "corrupt data" — both surface as a decryption failure.
 *
 * The filename is a hash of the user id rather than the id itself: it keeps the account id out
 * of directory listings, and unlike a sanitized id it cannot escape the userData directory or
 * realistically collide with another user's file (which would reintroduce the shared-file bug).
 */
function getOrgsFilePathForUser(userId: string): string {
  const scopeHash = createHash('sha256').update(userId).digest('hex').slice(0, 32);
  return join(userData, `orgs-${scopeHash}.json`);
}

/**
 * Binds org storage to the signed-in user: their scoped file plus the portable encryption key
 * derived from their user id server-side. Must be called after successful authentication before
 * reading/writing org data.
 */
export function bindOrgStorageToUser({ userId, encryptionKey }: { userId: string; encryptionKey: string }): void {
  if (!userId) {
    throw new Error('Cannot bind org storage: a userId is required to resolve the user-scoped org file');
  }
  if (!/^[0-9a-f]{64}$/i.test(encryptionKey)) {
    throw new Error(
      `Cannot bind org storage: the encryption key must be 64 hex characters (32 bytes), got ${encryptionKey.length} characters`,
    );
  }
  // Assigned as a single value so a validation failure can never leave one user's key paired
  // with another user's file.
  const path = getOrgsFilePathForUser(userId);
  const key = Buffer.from(encryptionKey, 'hex');
  if (ORG_SESSION?.path !== path || !ORG_SESSION.key.equals(key)) {
    ORG_SESSION = { id: randomUUID(), path, key };
    // Open/reveal permission belongs to the session that downloaded the file, not to whoever signs in next
    clearOpenableFiles();
  }
  // Invalidate in-memory cache so the next readOrgs() re-decrypts from disk with the new key.
  // Without this, a previously-cached empty result (from before the key was available) would persist.
  SALESFORCE_ORGS = undefined;
  JETSTREAM_ORGS = undefined;
  // The file transport persists info logs to disk, so the raw user id stays out of this message —
  // on a shared machine the log would otherwise accumulate a list of every account that signed in.
  // Support can still identify the file by hashing a candidate user id the same way.
  logger.info(`Org storage bound to user (${basename(ORG_SESSION.path)}) — in-memory org cache invalidated`);
}

export function getOrgSessionId(): string | undefined {
  return ORG_SESSION?.id;
}

/**
 * Who a long-running flow (connecting an org, which spans a browser round trip) was started for. Compare it with
 * `isAccountScopeCurrent` after the last await and immediately before saving, so credentials are never written
 * into the store of whichever account happens to be signed in by then.
 *
 * The session id pins the exact login when org storage was bound at the start. When it was not (a cold start whose
 * auth check could not reach the server), the cached Jetstream account stands in, so that storage binding later for
 * the same account does not invalidate the flow.
 */
export interface AccountScope {
  sessionId: string | undefined;
  jetstreamUserId: string | undefined;
}

export function captureAccountScope(): AccountScope {
  return { sessionId: ORG_SESSION?.id, jetstreamUserId: getAppData().userProfile?.id };
}

export function isAccountScopeCurrent(scope: AccountScope): boolean {
  const current = captureAccountScope();
  if (scope.sessionId !== undefined) {
    return current.sessionId === scope.sessionId;
  }
  return current.jetstreamUserId !== undefined && current.jetstreamUserId === scope.jetstreamUserId;
}

export function isOrgStorageBound(): boolean {
  return ORG_SESSION !== null;
}

/**
 * Clears all in-memory org state and unbinds org storage from the user.
 * Must be called on logout to prevent leaking one user's data into the next session,
 * which is especially important in VDI/AVD hot-desk environments.
 */
export function clearOrgState(): void {
  logger.info('Clearing org state (logout)');
  // Unbinding is what stops a post-logout write from landing in the previous user's file —
  // readOrgs and saveOrgs both refuse to touch disk without a session.
  ORG_SESSION = null;
  clearOpenableFiles();
  // Set to undefined (not []) so getSalesforceOrgs/getOrgGroups will re-read from disk
  // on next access, preventing a stale empty array from being written over the on-disk data.
  SALESFORCE_ORGS = undefined;
  JETSTREAM_ORGS = undefined;
}

/**
 * Encrypts org data using AES-256-GCM with the portable key.
 * Format: [4-byte magic 'JSEK'][12-byte IV][16-byte authTag][ciphertext]
 */
function encryptOrgsData(data: string, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([JSEK_MAGIC, iv, authTag, encrypted]);
}

/**
 * Decrypts org data encrypted with the portable AES-256-GCM format.
 */
function decryptOrgsData(data: Buffer, key: Buffer): string {
  const iv = data.subarray(4, 16);
  const authTag = data.subarray(16, 32);
  const encrypted = data.subarray(32);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

/** Prefix identifying a portably-encrypted token string */
const PORTABLE_TOKEN_PREFIX = 'jsek:';

/**
 * Encrypts a token string using the portable AES-256-GCM key.
 * Returns a prefixed base64 string: "jsek:<base64(iv + authTag + ciphertext)>"
 * Throws when no portable key is available: a machine-bound fallback (safeStorage/DPAPI) would not
 * survive roaming/VDI profiles, which is the reason the portable format exists.
 */
export function encryptTokenPortable(plaintext: string): string {
  const session = ORG_SESSION;
  if (!session) {
    throw new Error('Portable encryption key not available to encrypt token');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', session.key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return PORTABLE_TOKEN_PREFIX + Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

/** Decrypts a token string produced by `encryptTokenPortable`. */
export function decryptTokenPortable(encoded: string): string {
  if (!encoded.startsWith(PORTABLE_TOKEN_PREFIX)) {
    throw new Error('Unrecognized token format - the org needs to be re-authorized');
  }
  const session = ORG_SESSION;
  if (!session) {
    throw new Error('Portable encryption key not available to decrypt token');
  }
  const data = Buffer.from(encoded.slice(PORTABLE_TOKEN_PREFIX.length), 'base64');
  const iv = data.subarray(0, 12);
  const authTag = data.subarray(12, 28);
  const encrypted = data.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', session.key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

/**
 * Best-effort permission tightening for the non-atomic fallback writes. chmod can throw on Windows,
 * network shares, or restrictive file systems; the data has already been written successfully at this
 * point, so a chmod failure must not crash the app or be surfaced as a write failure — log and move on.
 */
function chmodBestEffort(path: string): void {
  try {
    chmodSync(path, SECURE_FILE_MODE);
  } catch (error) {
    logger.warn(`Unable to tighten permissions on ${path} (best-effort):`, error);
  }
}

function writeFile(path: string, data: string) {
  try {
    writeFileAtomic.sync(path, data, { mode: SECURE_FILE_MODE });
  } catch (error) {
    logger.error(`Error writing file ${path}:`, error);
    writeFileSync(path, data, { mode: SECURE_FILE_MODE });
    // writeFileSync's mode only applies when it creates the file; explicitly chmod so a pre-existing
    // world-readable file is tightened even when the atomic write (which replaces the inode) failed.
    chmodBestEffort(path);
  }
}

function readFile(path: string) {
  return readFileSync(path, 'utf8');
}

/**
 * ******************************
 * APP DATA
 * ******************************
 */

/**
 * True when this session started without usable app data, so a brand-new profile (and a brand-new
 * deviceId) was minted. Reported to the server on every request via the install header: a machine
 * that reports it on every launch has a userData directory that is not persisting - typically a
 * roaming/VDI profile - which otherwise shows up server-side as an endless stream of new devices
 * rather than a returning user.
 */
let isFreshAppDataProfile = false;

export const isFreshProfile = () => isFreshAppDataProfile;

function createFreshAppData(): AppData {
  isFreshAppDataProfile = true;
  return AppDataSchema.parse({});
}

export function getAppData(): AppData {
  try {
    if (APP_DATA) {
      return APP_DATA;
    }
    if (!existsSync(APP_DATA_FILE)) {
      const appData = createFreshAppData();
      writeFile(APP_DATA_FILE, JSON.stringify(appData));
      APP_DATA = appData;
      return appData;
    }
    let appData: AppData;
    try {
      const text = readFileSync(APP_DATA_FILE, 'utf8');
      const result = AppDataSchema.safeParse(JSON.parse(text));
      appData = result.success ? result.data : createFreshAppData();
    } catch (parseError) {
      // Missing, unreadable, or not valid JSON (e.g. a file from an old release that encrypted it)
      logger.warn('Unable to read app-data (not valid JSON). Starting fresh.', parseError);
      appData = createFreshAppData();
      writeFile(APP_DATA_FILE, JSON.stringify(appData));
    }
    APP_DATA = appData;
    return appData;
  } catch (ex) {
    logger.error('Error reading app data file', ex);
    const appData = createFreshAppData();
    writeFile(APP_DATA_FILE, JSON.stringify(appData));
    return appData;
  }
}

export function setAppData(appData: AppData) {
  try {
    appData = AppDataSchema.parse(appData);
    APP_DATA = appData;
    writeFile(APP_DATA_FILE, JSON.stringify(appData));
  } catch (ex) {
    logger.error('Error saving app data file', ex);
    return false;
  }
}

export function saveAuthResponseToAppData({
  deviceId,
  accessToken,
  userProfile,
}: {
  deviceId: string;
  accessToken: string;
  // The server-shaped profile, which is what `AppData` persists - desktop-local preferences are
  // stored separately and merged back in by `getFullUserProfile()`.
  userProfile: UserProfileUi;
}): AppData {
  const { exp } = jwtDecode<JwtPayload>(accessToken);
  const expiresAt = exp ? fromUnixTime(exp) : new Date();
  const authState: AppData = {
    deviceId,
    accessToken,
    userProfile,
    expiresAt: expiresAt.getTime(),
    lastChecked: Date.now(),
  };

  setAppData({
    // Carries over the values a sign-in does not own, such as the account the recent files belong to
    ...getAppData(),
    deviceId,
    accessToken,
    expiresAt: authState.expiresAt,
    lastChecked: authState.lastChecked,
    userProfile: authState.userProfile,
  });

  return authState;
}

/**
 * ******************************
 * USER PROFILE
 * ******************************
 */

export function getFullUserProfile() {
  const appData = getAppData();
  if (!appData.userProfile) {
    throw new Error('User profile not found');
  }
  const userPreferences = getUserPreferences();

  const userProfile: UserProfileUiDesktop = {
    id: appData.userProfile.id,
    email: appData.userProfile.email,
    name: appData.userProfile.name,
    emailVerified: true,
    picture: appData.userProfile.picture,
    preferences: userPreferences,
    entitlements: {
      googleDrive: false,
      desktop: false,
      chromeExtension: false,
      recordSync: true,
      analysisTools: true,
      salesforceCanvas: false,
    },
    teamMembership: appData.userProfile.teamMembership,
    subscriptions: [],
    // Server-resolved flags + signature captured from the last /desktop-app/auth/verify response.
    // The renderer verifies the signature before trusting them (fail-closed to code defaults).
    featureFlags: appData.userProfile.featureFlags ?? { ...DEFAULT_FEATURE_FLAGS },
    featureFlagsSignature: appData.userProfile.featureFlagsSignature,
  };

  return userProfile;
}

/**
 * ******************************
 * USER PREFERENCES
 * ******************************
 */

function readUserPreferences() {
  try {
    if (USER_PREFERENCES) {
      return USER_PREFERENCES;
    }
    if (!existsSync(USER_PREFERENCES_FILE)) {
      writeFile(USER_PREFERENCES_FILE, JSON.stringify(DesktopUserPreferencesSchema.parse({})));
    }
    const userPreferencesRaw = JSON.parse(readFile(USER_PREFERENCES_FILE));
    const userPreferences = DesktopUserPreferencesSchema.parse(userPreferencesRaw);
    USER_PREFERENCES = userPreferences;
    return userPreferences;
  } catch (ex) {
    logger.error('Error reading preferences file', ex);
    return DesktopUserPreferencesSchema.parse({});
  }
}

export function getUserPreferences() {
  return USER_PREFERENCES || readUserPreferences();
}

export function updateUserPreferences(preferences: Partial<DesktopUserPreferences>) {
  try {
    const updatedPreferences = DesktopUserPreferencesSchema.parse({ ...getUserPreferences(), ...preferences });
    USER_PREFERENCES = updatedPreferences;
    writeFile(USER_PREFERENCES_FILE, JSON.stringify(updatedPreferences));
  } catch (ex) {
    logger.error('Error saving preferences file', ex);
  }
  return getUserPreferences();
}

/**
 * Drops the preferences the main process owns from a renderer-supplied update.
 *
 * `dataHistoryFolder` and `fileDownload.downloadPath` both aim file I/O at a directory: history reads,
 * writes and recursive deletes go under the first, every download is silently saved under the second.
 * Only an OS folder dialog driven by the user in the main process may set either (`pickDataHistoryFolder`
 * and `pickDownloadFolder`), so renderer code - including a compromised renderer - can never point them
 * at a path it chose. The renderer round-trips whole preference snapshots, so the stored values are
 * kept rather than cleared; the one renderer-settable value is an empty download path, which only
 * turns the save-as prompt back on.
 */
function withoutMainProcessOwnedPreferences(preferences: Partial<DesktopUserPreferences>): Partial<DesktopUserPreferences> {
  const { dataHistoryFolder: _mainProcessOwnedFolder, fileDownload, ...rendererPreferences } = preferences;
  if (!fileDownload) {
    return rendererPreferences;
  }
  const { downloadPath: rendererDownloadPath, ...rendererFileDownload } = fileDownload;
  const storedFileDownload = getUserPreferences().fileDownload;
  return {
    ...rendererPreferences,
    fileDownload: {
      ...storedFileDownload,
      ...rendererFileDownload,
      downloadPath: rendererDownloadPath === '' ? '' : (storedFileDownload?.downloadPath ?? ''),
    },
  };
}

/**
 * The only way renderer-supplied preferences are saved - the `setPreferences` IPC handler and the
 * `/api/me/profile` desktop route both come through here. Main-process writers use `updateUserPreferences`.
 */
export function updateUserPreferencesFromRenderer(preferences: Partial<DesktopUserPreferences>) {
  return updateUserPreferences(withoutMainProcessOwnedPreferences(preferences));
}

/** Main-process-only setter for the auto-save download folder - see `withoutMainProcessOwnedPreferences`. */
export function setDownloadFolderPath(downloadPath: string) {
  return updateUserPreferences({ fileDownload: { ...getUserPreferences().fileDownload, omitPrompt: true, downloadPath } });
}

/**
 * Main-process-only setter for the data history folder - see `withoutMainProcessOwnedPreferences`.
 *
 * Unlike `updateUserPreferences` this throws when the file cannot be saved. The caller deletes the previous folder
 * next, so a change that only existed in memory would leave the history unreachable after a restart.
 */
export function saveDataHistoryFolderPreference(dataHistoryFolder: string) {
  const updatedPreferences = DesktopUserPreferencesSchema.parse({ ...getUserPreferences(), dataHistoryFolder });
  writeFile(USER_PREFERENCES_FILE, JSON.stringify(updatedPreferences));
  USER_PREFERENCES = updatedPreferences;
}

/**
 * ******************************
 * JETSTREAM AND SALESFORCE ORGS
 * ******************************
 */

/**
 * An org file that exists but could not be loaded: it could not be read, or its content did not parse or validate.
 *
 * This is never treated as "no orgs". The file is left exactly as it is and every read and write that needs it fails
 * with this error, because the next save would otherwise replace everything in it with whatever was loaded.
 * A file that does not exist is not an error - that is simply an account with no orgs yet.
 */
export class OrgFileReadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OrgFileReadError';
  }
}

const isFileNotFoundError = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/**
 * Loads both collections together from the cache or the signed-in user's file, and throws `OrgFileReadError` when an
 * existing file cannot be loaded. Both collections are always loaded as one unit, so a caller can never hold one
 * loaded and one empty.
 *
 * The one failure that is recovered rather than reported is a file that cannot be decrypted: it is moved aside to a
 * timestamped backup and the account starts clean. Failures are never cached, so the next call tries again.
 */
function loadOrgs(): OrgsPersistence {
  if (JETSTREAM_ORGS && SALESFORCE_ORGS) {
    return { jetstreamOrganizations: JETSTREAM_ORGS, salesforceOrgs: SALESFORCE_ORGS };
  }
  const session = ORG_SESSION;
  // No user to attribute a read to — cold start before auth completes, or after logout. The data
  // cannot be decrypted without the user's key anyway. The caller retries once auth lands and
  // binds a user. Nothing can be saved without a session, so this empty result can never be written back.
  if (!session) {
    logger.info('Orgs requested before org storage is bound to a user — returning empty');
    return { jetstreamOrganizations: [], salesforceOrgs: [] };
  }

  let rawData: Buffer;
  try {
    rawData = readFileSync(session.path);
  } catch (readError) {
    if (isFileNotFoundError(readError)) {
      JETSTREAM_ORGS = [];
      SALESFORCE_ORGS = [];
      return { jetstreamOrganizations: JETSTREAM_ORGS, salesforceOrgs: SALESFORCE_ORGS };
    }
    logger.error('Error reading orgs file', readError);
    throw new OrgFileReadError('Your saved orgs could not be read. Nothing was changed - please try again.', { cause: readError });
  }

  let orgsJson: string;
  try {
    orgsJson = decryptOrgsData(rawData, session.key);
  } catch (decryptError) {
    // The file is scoped to this user and only ever written with this user's key, so a failure
    // here means real corruption or a rotated server secret — never another account's data.
    // Move it aside to a timestamped backup for postmortem debugging, then start clean. If it cannot be
    // moved aside the original must stay where it is, so nothing is deleted and nothing can be saved over it.
    logger.warn('Unable to decrypt orgs file (corruption or rotated server secret). Backing up and starting fresh.', decryptError);
    const corruptBackupPath = `${session.path}.corrupt-${Date.now()}`;
    try {
      renameSync(session.path, corruptBackupPath);
      logger.info(`Backed up unreadable orgs file to ${corruptBackupPath}`);
    } catch (renameError) {
      logger.error('Failed to back up unreadable orgs file; leaving it untouched', renameError);
      throw new OrgFileReadError('Your saved orgs could not be decrypted and the file could not be backed up. Nothing was changed.', {
        cause: renameError,
      });
    }
    return { jetstreamOrganizations: [], salesforceOrgs: [] };
  }

  let orgs: OrgsPersistence;
  try {
    orgs = OrgsPersistenceSchema.parse(JSON.parse(orgsJson));
  } catch (parseError) {
    // Authenticated by the cipher yet not in a shape this version understands (e.g. written by a newer version)
    logger.error('Orgs file decrypted but its content is not valid', parseError);
    throw new OrgFileReadError('Your saved orgs are in a format this version of Jetstream cannot read. Nothing was changed.', {
      cause: parseError,
    });
  }
  JETSTREAM_ORGS = orgs.jetstreamOrganizations;
  SALESFORCE_ORGS = orgs.salesforceOrgs;
  logger.info(`readOrgs: loaded ${orgs.salesforceOrgs.length} orgs and ${orgs.jetstreamOrganizations.length} groups from disk`);

  return orgs;
}

/**
 * Writes the encrypted org payload to the signed-in user's file, owner-readable only.
 *
 * Always atomic: the data goes to a temporary file next to the target and replaces it in one rename, so the last
 * complete file survives a failed write (a full disk, a lost share). There is deliberately no direct-write
 * fallback, since a write that fails halfway through the real file leaves it truncated and undecryptable.
 * The one retry only drops the fsync, which some network and virtual file systems reject, and is still atomic.
 */
function writeOrgsFile({ path }: OrgSession, encrypted: Buffer) {
  try {
    writeFileAtomic.sync(path, encrypted, { mode: SECURE_FILE_MODE });
  } catch (error) {
    logger.error('Error writing orgs file (atomic), retrying without fsync:', error);
    writeFileAtomic.sync(path, encrypted, { mode: SECURE_FILE_MODE, fsync: false });
  }
}

/**
 * Persists the proposed collections and only then publishes them to the in-memory cache, so a failed save leaves both
 * the file and what every later read sees exactly as they were. Callers build `proposed` without modifying cached
 * arrays or records.
 *
 * Throws when the org data cannot be persisted, whether because storage is not bound to a user or
 * because the write itself failed. Every mutating API routes its write through here and surfaces a
 * thrown error to the renderer, so a caller that gets no error can trust the change reached disk.
 *
 * Both failures are reachable while the app looks perfectly healthy: a cold start whose auth check
 * hits a network error keeps the cached session without ever binding org storage, and a full or
 * read-only disk fails the write. Swallowing either lets a mutation report success on nothing.
 */
function saveOrgs(proposed: OrgsPersistence): void {
  const session = ORG_SESSION;
  // Without a session there is no key to encrypt with, and the write would land in whichever
  // user's file was last active.
  if (!session) {
    logger.error('saveOrgs: org storage is not bound to a user — refusing the write to prevent data loss');
    throw new Error('Org storage is not bound to a signed-in user — sign in again before changing orgs');
  }
  try {
    writeOrgsFile(session, encryptOrgsData(JSON.stringify(proposed), session.key));
    logger.info(`saveOrgs: wrote ${proposed.salesforceOrgs.length} orgs and ${proposed.jetstreamOrganizations.length} groups`);
  } catch (ex) {
    logger.error('Error saving orgs file', ex);
    throw ex;
  }
  JETSTREAM_ORGS = proposed.jetstreamOrganizations;
  SALESFORCE_ORGS = proposed.salesforceOrgs;
}

/**
 * ******************************
 * JETSTREAM ORGS
 * ******************************
 */

export function getOrgGroups() {
  return JETSTREAM_ORGS || loadOrgs().jetstreamOrganizations;
}

export function createOrgGroup(payload: { name: string; description: string | null }) {
  const newJetstreamOrg: JetstreamOrganizationServer = {
    id: randomUUID(),
    ...payload,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    orgs: [],
  };
  const jetstreamOrganization = JetstreamOrganizationSchema.parse(newJetstreamOrg);
  const { jetstreamOrganizations, salesforceOrgs } = loadOrgs();

  saveOrgs({ jetstreamOrganizations: [...jetstreamOrganizations, jetstreamOrganization], salesforceOrgs });
  return newJetstreamOrg;
}

export function updateOrgGroup(id: string, { name, description }: { name: string; description: string | null }) {
  const { jetstreamOrganizations: currentGroups, salesforceOrgs } = loadOrgs();
  const jetstreamOrganizations = currentGroups.map((org) => {
    if (org.id === id) {
      return JetstreamOrganizationSchema.parse({
        ...org,
        name,
        description,
        updatedAt: new Date().toISOString(),
      });
    }
    return org;
  });

  const jetstreamOrganization = jetstreamOrganizations.find((org) => org.id === id);
  if (!jetstreamOrganization) {
    throw new Error(`Jetstream organization with id ${id} not found`);
  }

  saveOrgs({ jetstreamOrganizations, salesforceOrgs });
  return jetstreamOrganization;
}

export function deleteOrgGroup(id: string) {
  const { jetstreamOrganizations: currentGroups, salesforceOrgs: currentOrgs } = loadOrgs();
  const jetstreamOrganizations = currentGroups.filter((org) => org.id !== id);

  const salesforceOrgs = currentOrgs.map((org) => (org.jetstreamOrganizationId === id ? { ...org, jetstreamOrganizationId: null } : org));

  saveOrgs({ jetstreamOrganizations, salesforceOrgs });
  return jetstreamOrganizations;
}

export function deleteOrgGroupAndAllOrgs(id: string) {
  const { jetstreamOrganizations: currentGroups, salesforceOrgs: currentOrgs } = loadOrgs();
  const jetstreamOrganizations = currentGroups.filter((org) => org.id !== id);

  const salesforceOrgs = currentOrgs.filter((org) => org.jetstreamOrganizationId !== id);

  saveOrgs({ jetstreamOrganizations, salesforceOrgs });
  return jetstreamOrganizations;
}

/** The collections with an org taken out of every group and, when `orgGroupId` is given, placed in that one */
function withOrgMovedToGroup(
  { jetstreamOrganizations, salesforceOrgs }: OrgsPersistence,
  { orgGroupId, uniqueId }: { uniqueId: string; orgGroupId: string | null },
): OrgsPersistence {
  return {
    jetstreamOrganizations: jetstreamOrganizations.map((group) => {
      // Removed everywhere first, so that an org that is already in its group is not listed there twice
      const orgs = group.orgs.filter((org) => org.uniqueId !== uniqueId);
      if (group.id === orgGroupId) {
        orgs.push({ uniqueId });
      }
      return { ...group, orgs };
    }),
    salesforceOrgs: salesforceOrgs.map((org) => (org.uniqueId === uniqueId ? { ...org, jetstreamOrganizationId: orgGroupId } : org)),
  };
}

export function moveSalesforceOrgToJetstreamOrg({ orgGroupId, uniqueId }: { uniqueId: string; orgGroupId: string | null }) {
  const proposed = withOrgMovedToGroup(loadOrgs(), { orgGroupId, uniqueId });
  saveOrgs(proposed);
  return proposed;
}

/**
 * ******************************
 * SALESFORCE ORGS
 * ******************************
 */

export function getSalesforceOrgs() {
  return SALESFORCE_ORGS || loadOrgs().salesforceOrgs;
}

export function removeSalesforceOrg(uniqueId: string) {
  const { jetstreamOrganizations: currentGroups, salesforceOrgs: currentOrgs } = loadOrgs();
  const salesforceOrgs = currentOrgs.filter((org) => org.uniqueId !== uniqueId);
  const jetstreamOrganizations = currentGroups.map((group) => ({ ...group, orgs: group.orgs.filter((org) => org.uniqueId !== uniqueId) }));
  saveOrgs({ jetstreamOrganizations, salesforceOrgs });
  return salesforceOrgs;
}

/** Saves the orgs after applying `change` to the one with `uniqueId`, leaving the cached records untouched until the save succeeds */
function saveWithOrgChange(uniqueId: string, change: (org: SalesforceOrgServer) => SalesforceOrgServer) {
  const { jetstreamOrganizations, salesforceOrgs: currentOrgs } = loadOrgs();
  const salesforceOrgs = currentOrgs.map((org) => (org.uniqueId === uniqueId ? change(org) : org));
  saveOrgs({ jetstreamOrganizations, salesforceOrgs });
  return salesforceOrgs;
}

export function updateSalesforceOrg(uniqueId: string, payload: { label: string; color?: string | null }) {
  return saveWithOrgChange(uniqueId, (org) => ({ ...org, ...payload }));
}

/**
 * The org as the renderer may see it: no token material, and how its tokens are bound in place of the DPoP key they
 * are bound to.
 */
export function toRendererOrg({ accessToken: _accessToken, dpop, dpopNonce: _dpopNonce, ...org }: SalesforceOrgServer) {
  return { ...org, tokenBinding: dpop ? ('dpop' as const) : ('bearer' as const) };
}

/**
 * The encrypted DPoP key of an org, or null when its tokens are bearer tokens. Every reconnect stores a new value, so
 * comparing it also tells whether the org still has the credentials something was started with.
 */
export function getOrgDpop(uniqueId: string): string | null {
  return getSalesforceOrgs().find((org) => org.uniqueId === uniqueId)?.dpop ?? null;
}

export function getOrgDpopNonce(uniqueId: string): string | null {
  return getSalesforceOrgs().find((org) => org.uniqueId === uniqueId)?.dpopNonce ?? null;
}

export function updateOrgDpopNonce(uniqueId: string, dpopNonce: string) {
  return saveWithOrgChange(uniqueId, (org) => ({ ...org, dpopNonce }));
}

export function updateAccessTokens(uniqueId: string, payload: { accessToken: string; refreshToken: string }) {
  const accessToken = encryptTokenPortable(`${payload.accessToken} ${payload.refreshToken}`);
  return saveWithOrgChange(uniqueId, (org) => ({ ...org, accessToken }));
}

/**
 * Update any property of the org, internal use only
 */
export function updateSalesforceOrg_UNSAFE(uniqueId: string, data: Partial<SalesforceOrgUi>) {
  return saveWithOrgChange(uniqueId, (org) => ({ ...org, ...data }));
}

export function getSalesforceOrgById(uniqueId: string): SalesforceOrgUi | undefined {
  return getSalesforceOrgs().find((org) => org.uniqueId === uniqueId) as SalesforceOrgUi;
}

/**
 * `dpop` and `dpopNonce` belong to the tokens in `salesforceOrgUi.accessToken`: whenever new tokens are saved they replace what was
 * stored, so reconnecting with bearer tokens clears the key of the tokens they replace.
 */
export function createOrUpdateSalesforceOrg(
  salesforceOrgUi: Partial<SalesforceOrgUi>,
  { dpop, dpopNonce }: Pick<SalesforceOrgServer, 'dpop' | 'dpopNonce'> = {},
) {
  let newOrg: SalesforceOrgServer;
  const existingOrg = getSalesforceOrgById(salesforceOrgUi.uniqueId!);
  if (existingOrg) {
    newOrg = {
      jetstreamOrganizationId: salesforceOrgUi.jetstreamOrganizationId ?? existingOrg.jetstreamOrganizationId,
      uniqueId: salesforceOrgUi.uniqueId ?? existingOrg.uniqueId,
      accessToken: salesforceOrgUi.accessToken ?? existingOrg.accessToken,
      dpop: salesforceOrgUi.accessToken ? (dpop ?? null) : getOrgDpop(existingOrg.uniqueId),
      dpopNonce: salesforceOrgUi.accessToken ? (dpopNonce ?? null) : getOrgDpopNonce(existingOrg.uniqueId),
      instanceUrl: salesforceOrgUi.instanceUrl ?? existingOrg.instanceUrl,
      loginUrl: salesforceOrgUi.loginUrl ?? existingOrg.loginUrl,
      userId: salesforceOrgUi.userId ?? existingOrg.userId,
      email: salesforceOrgUi.email ?? existingOrg.email,
      label: salesforceOrgUi.label ?? existingOrg.label,
      color: salesforceOrgUi.color ?? existingOrg.color,
      organizationId: salesforceOrgUi.organizationId ?? existingOrg.organizationId,
      username: salesforceOrgUi.username ?? existingOrg.username,
      displayName: salesforceOrgUi.displayName ?? existingOrg.displayName,
      thumbnail: salesforceOrgUi.thumbnail ?? existingOrg.thumbnail,
      apiVersion: salesforceOrgUi.apiVersion ?? existingOrg.apiVersion,
      orgName: salesforceOrgUi.orgName ?? existingOrg.orgName,
      orgCountry: salesforceOrgUi.orgCountry ?? existingOrg.orgCountry,
      orgOrganizationType: salesforceOrgUi.orgOrganizationType ?? existingOrg.orgOrganizationType,
      orgInstanceName: salesforceOrgUi.orgInstanceName ?? existingOrg.orgInstanceName,
      orgIsSandbox: salesforceOrgUi.orgIsSandbox ?? existingOrg.orgIsSandbox,
      orgLanguageLocaleKey: salesforceOrgUi.orgLanguageLocaleKey ?? existingOrg.orgLanguageLocaleKey,
      orgNamespacePrefix: salesforceOrgUi.orgNamespacePrefix ?? existingOrg.orgNamespacePrefix,
      orgTrialExpirationDate: salesforceOrgUi.orgTrialExpirationDate ?? existingOrg.orgTrialExpirationDate,
      filterText: salesforceOrgUi.filterText ?? `${salesforceOrgUi.username}${salesforceOrgUi.orgName}${salesforceOrgUi.label}`,
      connectionError: null,
    };
  } else {
    newOrg = {
      jetstreamOrganizationId: salesforceOrgUi.jetstreamOrganizationId,
      label: salesforceOrgUi.label || salesforceOrgUi.username!,
      uniqueId: salesforceOrgUi.uniqueId!,
      accessToken: salesforceOrgUi.accessToken!,
      dpop: dpop ?? null,
      dpopNonce: dpopNonce ?? null,
      instanceUrl: salesforceOrgUi.instanceUrl!,
      loginUrl: salesforceOrgUi.loginUrl!,
      userId: salesforceOrgUi.userId!,
      email: salesforceOrgUi.email!,
      organizationId: salesforceOrgUi.organizationId!,
      username: salesforceOrgUi.username!,
      displayName: salesforceOrgUi.displayName!,
      thumbnail: salesforceOrgUi.thumbnail,
      apiVersion: salesforceOrgUi.apiVersion,
      orgName: salesforceOrgUi.orgName,
      orgCountry: salesforceOrgUi.orgCountry,
      orgOrganizationType: salesforceOrgUi.orgOrganizationType,
      orgInstanceName: salesforceOrgUi.orgInstanceName,
      orgIsSandbox: salesforceOrgUi.orgIsSandbox,
      orgLanguageLocaleKey: salesforceOrgUi.orgLanguageLocaleKey,
      orgNamespacePrefix: salesforceOrgUi.orgNamespacePrefix,
      orgTrialExpirationDate: salesforceOrgUi.orgTrialExpirationDate,
      connectionError: null,
      filterText: `${salesforceOrgUi.username}${salesforceOrgUi.orgName}${salesforceOrgUi.label}`,
    };
  }
  const current = loadOrgs();
  // The org ends up in the group it names (or in none), and the saved record says so too
  const orgGroupId = newOrg.jetstreamOrganizationId ?? null;
  const savedOrg: SalesforceOrgServer = { ...newOrg, jetstreamOrganizationId: orgGroupId };
  const salesforceOrgs = current.salesforceOrgs.some((org) => org.uniqueId === savedOrg.uniqueId)
    ? current.salesforceOrgs.map((org) => (org.uniqueId === savedOrg.uniqueId ? savedOrg : org))
    : [...current.salesforceOrgs, savedOrg];

  saveOrgs(
    withOrgMovedToGroup(
      { jetstreamOrganizations: current.jetstreamOrganizations, salesforceOrgs },
      { orgGroupId, uniqueId: savedOrg.uniqueId },
    ),
  );
  return savedOrg;
}
