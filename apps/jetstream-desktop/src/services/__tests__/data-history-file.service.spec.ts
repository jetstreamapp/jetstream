import { getDataHistoryUserScopeDirName } from '@jetstream/shared/utils';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Exercises the native Data History file handler against the REAL filesystem (per-test temp
 * dirs) so copy/rename/stream semantics behave exactly as in production. Only the Electron and
 * preference boundaries are mocked.
 */

const mocks = vi.hoisted(() => ({
  userDataDir: '',
  preferences: {} as { dataHistoryFolder?: string },
  saveDataHistoryFolderPreference: vi.fn(),
  /** The main process's own record of who is signed in — what the scope is derived from */
  appData: { userProfile: undefined as { id: string } | undefined },
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => mocks.userDataDir),
  },
}));

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../persistence.service', () => ({
  getAppData: vi.fn(() => mocks.appData),
  getUserPreferences: vi.fn(() => mocks.preferences),
  saveDataHistoryFolderPreference: mocks.saveDataHistoryFolderPreference,
}));

const TEXT_ENCODER = new TextEncoder();
const GZIP_MAGIC = [0x1f, 0x8b];
const SPEC_USER_ID = 'user-spec-a';
const OTHER_USER_ID = 'user-spec-b';
/**
 * The scope the main process derives for the signed-in user — the renderer sends the same value on
 * `init` (both sides share `getDataHistoryUserScopeDirName`), and `init` refuses anything else
 */
const SPEC_SCOPE_DIR = await getDataHistoryUserScopeDirName(SPEC_USER_ID);
const OTHER_SCOPE_DIR = await getDataHistoryUserScopeDirName(OTHER_USER_ID);
/**
 * Every op arrives from SOME renderer window in production (the IPC handler always supplies
 * `event.sender.id`); this is the spec's default window. Tests about cross-window isolation pass
 * their own.
 */
const CONTEXT = { senderId: 1 };

type DataHistoryFileService = typeof import('../data-history-file.service');

/** Sign a user in (or out, with `null`) as far as the main process is concerned */
function signIn(userId: string | null) {
  mocks.appData.userProfile = userId ? { id: userId } : undefined;
}

/**
 * Import the service and bind it to the signed-in user, as the renderer's `init` op does before
 * any other op. Every path op resolves under the scope, so an uninitialized service is unusable by
 * design. `handleDataHistoryOp` is wrapped so the default window context can be omitted.
 */
async function importService() {
  const module = await import('../data-history-file.service');
  const service = {
    ...module,
    handleDataHistoryOp: (request: Parameters<DataHistoryFileService['handleDataHistoryOp']>[0], context = CONTEXT) =>
      module.handleDataHistoryOp(request, context),
  };
  await service.handleDataHistoryOp({ op: 'init', scopeDir: SPEC_SCOPE_DIR });
  return service;
}

/** The history CONTAINER: `<userData>/data-history` — what the folder preference points at */
function defaultBaseDir() {
  return join(mocks.userDataDir, 'data-history');
}

/** Where this user's files actually live: `<container>/<scope>` */
function scopedBaseDir() {
  return join(defaultBaseDir(), SPEC_SCOPE_DIR);
}

vi.setConfig({ testTimeout: 30_000 });

describe('data-history-file.service', () => {
  let tempRoot: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    tempRoot = await fs.mkdtemp(join(tmpdir(), 'jetstream-data-history-test-'));
    mocks.userDataDir = join(tempRoot, 'user-data');
    mocks.preferences = {};
    mocks.saveDataHistoryFolderPreference.mockImplementation((dataHistoryFolder: string) => {
      mocks.preferences.dataHistoryFolder = dataHistoryFolder;
    });
    signIn(SPEC_USER_ID);
    await fs.mkdir(mocks.userDataDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  // ────────────────────────────────────────────────
  // write-file (atomic temp+rename)
  // ────────────────────────────────────────────────

  describe('write-file', () => {
    it('round-trips plain and gzip files and leaves no .tmp residue', async () => {
      const service = await importService();

      const plain = await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('{"a":1}'),
      });
      expect(plain).toEqual({ bytes: 7 });

      const content = 'Name\n' + Array.from({ length: 500 }, (_, i) => `row-${i}`).join('\n');
      const gzipped = (await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/input.csv.gz',
        gzip: true,
        bytes: TEXT_ENCODER.encode(content),
      })) as { bytes: number };
      expect(gzipped.bytes).toBeGreaterThan(0);
      expect(gzipped.bytes).toBeLessThan(content.length);

      const rawGzip = await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_a', 'input.csv.gz'));
      expect([rawGzip[0], rawGzip[1]]).toEqual(GZIP_MAGIC);
      expect(gunzipSync(rawGzip).toString('utf8')).toBe(content);

      const readBack = (await service.handleDataHistoryOp({
        op: 'read-file',
        path: 'org-1/dh_a/manifest.json',
        gunzip: false,
      })) as Uint8Array;
      expect(Buffer.from(readBack).toString('utf8')).toBe('{"a":1}');

      const entryFiles = await fs.readdir(join(scopedBaseDir(), 'org-1', 'dh_a'));
      expect(entryFiles.some((fileName) => fileName.endsWith('.tmp'))).toBe(false);
    });

    it('replaces an existing file in place', async () => {
      const service = await importService();
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('v1'),
      });
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('v2'),
      });
      const onDisk = await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_a', 'manifest.json'), 'utf8');
      expect(onDisk).toBe('v2');
    });

    it('rejects traversal paths', async () => {
      const service = await importService();
      await expect(
        service.handleDataHistoryOp({ op: 'write-file', path: '../evil.json', gzip: false, bytes: TEXT_ENCODER.encode('x') }),
      ).rejects.toThrow(/Invalid path segment/);
    });
  });

  // ────────────────────────────────────────────────
  // chunked reads (large payloads must not cross IPC as one buffer)
  // ────────────────────────────────────────────────

  describe('read-file-chunk', () => {
    const content = 'abcdefghij';

    async function seedFile() {
      const service = await importService();
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_chunk/results.csv',
        gzip: false,
        bytes: TEXT_ENCODER.encode(content),
      });
      return service;
    }

    it('returns the requested slice plus the total size so the caller can walk to EOF', async () => {
      const service = await seedFile();
      const chunks: string[] = [];
      let offset = 0;
      let totalBytes = 0;
      for (;;) {
        const result = (await service.handleDataHistoryOp({
          op: 'read-file-chunk',
          path: 'org-1/dh_chunk/results.csv',
          offset,
          length: 4,
        })) as {
          bytes: Uint8Array;
          totalBytes: number;
        };
        totalBytes = result.totalBytes;
        offset += result.bytes.byteLength;
        if (result.bytes.byteLength === 0) {
          break;
        }
        chunks.push(Buffer.from(result.bytes).toString('utf8'));
        if (offset >= result.totalBytes) {
          break;
        }
      }
      expect(totalBytes).toBe(content.length);
      expect(chunks).toEqual(['abcd', 'efgh', 'ij']);
      expect(chunks.join('')).toBe(content);
    });

    it('clamps a read that runs past the end rather than failing', async () => {
      const service = await seedFile();
      const result = (await service.handleDataHistoryOp({
        op: 'read-file-chunk',
        path: 'org-1/dh_chunk/results.csv',
        offset: 8,
        length: 1024,
      })) as { bytes: Uint8Array; totalBytes: number };
      expect(Buffer.from(result.bytes).toString('utf8')).toBe('ij');
      expect(result.totalBytes).toBe(content.length);

      const past = (await service.handleDataHistoryOp({
        op: 'read-file-chunk',
        path: 'org-1/dh_chunk/results.csv',
        offset: 10,
        length: 1024,
      })) as { bytes: Uint8Array; totalBytes: number };
      expect(past.bytes.byteLength).toBe(0);
    });

    it('rejects traversal paths', async () => {
      const service = await importService();
      await expect(service.handleDataHistoryOp({ op: 'read-file-chunk', path: '../evil.json', offset: 0, length: 10 })).rejects.toThrow(
        /Invalid path segment/,
      );
    });
  });

  // ────────────────────────────────────────────────
  // streaming writes
  // ────────────────────────────────────────────────

  describe('streams', () => {
    it('streams chunks into a plain file and reports bytes', async () => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_b/results.csv', gzip: false })) as {
        streamId: number;
      };
      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('_id,_success\n') });
      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('001,true') });
      const closed = (await service.handleDataHistoryOp({ op: 'stream-close', streamId })) as { bytes: number };

      const onDisk = await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_b', 'results.csv'), 'utf8');
      expect(onDisk).toBe('_id,_success\n001,true');
      expect(closed.bytes).toBe(onDisk.length);
    });

    it('streams chunks into one valid gzip file', async () => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_b/results.csv.gz', gzip: true })) as {
        streamId: number;
      };
      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('_id,_success\n') });
      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('001,true') });
      const closed = (await service.handleDataHistoryOp({ op: 'stream-close', streamId })) as { bytes: number };

      const rawGzip = await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_b', 'results.csv.gz'));
      expect([rawGzip[0], rawGzip[1]]).toEqual(GZIP_MAGIC);
      expect(gunzipSync(rawGzip).toString('utf8')).toBe('_id,_success\n001,true');
      expect(closed.bytes).toBe(rawGzip.byteLength);
    });

    it('stream-abort discards the partial file', async () => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_c/results.csv', gzip: false })) as {
        streamId: number;
      };
      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('partial') });
      await service.handleDataHistoryOp({ op: 'stream-abort', streamId });
      await expect(fs.access(join(scopedBaseDir(), 'org-1', 'dh_c', 'results.csv'))).rejects.toThrow();
    });

    it('rejects stream ops from a different sender than the one that opened the stream', async () => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp(
        { op: 'open-stream', path: 'org-1/dh_owner/results.csv', gzip: false },
        { senderId: 1 },
      )) as { streamId: number };

      await expect(
        service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('x') }, { senderId: 2 }),
      ).rejects.toThrow(/Unknown streamId/);
      await expect(service.handleDataHistoryOp({ op: 'stream-close', streamId }, { senderId: 2 })).rejects.toThrow(/Unknown streamId/);
      // An abort from the wrong sender is silently ignored — the stream keeps working for its owner
      await service.handleDataHistoryOp({ op: 'stream-abort', streamId }, { senderId: 2 });

      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('mine') }, { senderId: 1 });
      await service.handleDataHistoryOp({ op: 'stream-close', streamId }, { senderId: 1 });
      expect(await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_owner', 'results.csv'), 'utf8')).toBe('mine');
    });

    it('refuses delete-dir while a stream is open under that directory', async () => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_del/results.csv', gzip: false })) as {
        streamId: number;
      };

      await expect(service.handleDataHistoryOp({ op: 'delete-dir', path: 'org-1/dh_del' })).rejects.toThrow(/still being written/);

      await service.handleDataHistoryOp({ op: 'stream-close', streamId });
      await expect(service.handleDataHistoryOp({ op: 'delete-dir', path: 'org-1/dh_del' })).resolves.toBeUndefined();
      await expect(fs.access(join(scopedBaseDir(), 'org-1', 'dh_del'))).rejects.toThrow();
    });

    it('refuses delete-dir while a file under that directory is still closing', async () => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_del/results.csv', gzip: false })) as {
        streamId: number;
      };

      const closing = service.handleDataHistoryOp({ op: 'stream-close', streamId });

      await expect(service.handleDataHistoryOp({ op: 'delete-dir', path: 'org-1/dh_del' })).rejects.toThrow(/still being written/);
      await closing;
    });

    it('an fs error surfaces on the next stream op instead of crashing the process', async () => {
      const service = await importService();
      // Pre-create a DIRECTORY at the exact file path so the WriteStream's lazy open fails
      // (EISDIR) and emits 'error' with no op in flight.
      await fs.mkdir(join(scopedBaseDir(), 'org-1', 'dh_d', 'results.csv'), { recursive: true });
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_d/results.csv', gzip: false })) as {
        streamId: number;
      };
      // Give the async open-failure 'error' event time to fire — an unhandled 'error' here would
      // crash the (test) process, which is exactly the regression this guards against.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));

      await expect(service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('x') })).rejects.toThrow();
      // The stream was torn down, so later ops reject rather than hang
      await expect(service.handleDataHistoryOp({ op: 'stream-close', streamId })).rejects.toThrow();
      // Abort remains safe to call
      await expect(service.handleDataHistoryOp({ op: 'stream-abort', streamId })).resolves.toBeUndefined();
    });
  });

  describe('abortDataHistoryStreamsForSender', () => {
    it('tears down a reloaded renderer’s streams and unblocks folder relocation', async () => {
      // A renderer that reloads mid-capture never sends stream-close/abort. Without this teardown
      // its file handle stays open for the life of the process and setDataHistoryFolderPath rejects
      // forever, so the user could never change their history folder again.
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp(
        { op: 'open-stream', path: 'org-1/dh_reload/results.csv', gzip: false },
        { senderId: 1 },
      )) as { streamId: number };
      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('partial') }, { senderId: 1 });

      const newParent = join(tempRoot, 'after-reload');
      await fs.mkdir(newParent, { recursive: true });
      await expect(service.setDataHistoryFolderPath(newParent)).rejects.toThrow(/while history files are being written/);

      await service.abortDataHistoryStreamsForSender(1);

      // partial file discarded, stream forgotten, and relocation works again
      await expect(fs.access(join(scopedBaseDir(), 'org-1', 'dh_reload', 'results.csv'))).rejects.toThrow();
      await expect(
        service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('x') }, { senderId: 1 }),
      ).rejects.toThrow(/Unknown streamId/);
      await expect(service.setDataHistoryFolderPath(newParent)).resolves.toBe(join(newParent, 'jetstream-data-history'));
    });

    it('leaves streams opened by other renderers alone', async () => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp(
        { op: 'open-stream', path: 'org-1/dh_other/results.csv', gzip: false },
        { senderId: 2 },
      )) as { streamId: number };

      await service.abortDataHistoryStreamsForSender(1);

      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('still open') }, { senderId: 2 });
      await service.handleDataHistoryOp({ op: 'stream-close', streamId }, { senderId: 2 });
      expect(await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_other', 'results.csv'), 'utf8')).toBe('still open');
    });
  });

  // ────────────────────────────────────────────────
  // folder relocation
  // ────────────────────────────────────────────────

  describe('setDataHistoryFolderPath', () => {
    it('moves existing history and persists the preference', async () => {
      const service = await importService();
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('{}'),
      });

      const newParent = join(tempRoot, 'new-location');
      await fs.mkdir(newParent, { recursive: true });
      const result = await service.setDataHistoryFolderPath(newParent);

      const expectedTarget = join(newParent, 'jetstream-data-history');
      expect(result).toBe(expectedTarget);
      expect(mocks.preferences.dataHistoryFolder).toBe(expectedTarget);
      const moved = await fs.readFile(join(expectedTarget, SPEC_SCOPE_DIR, 'org-1', 'dh_a', 'manifest.json'), 'utf8');
      expect(moved).toBe('{}');
      // Old base dir removed after a successful copy
      await expect(fs.access(defaultBaseDir())).rejects.toThrow();
    });

    it('repoints the preference BEFORE removing the previous folder, so a crash mid-removal never strands the copy', async () => {
      const service = await importService();
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('{}'),
      });
      const newParent = join(tempRoot, 'ordered-location');
      await fs.mkdir(newParent, { recursive: true });
      const expectedTarget = join(newParent, 'jetstream-data-history');

      // Reads are not guarded by the relocation flag, so between copy and removal they must already
      // resolve to the complete copy — i.e. the preference has to be repointed by the time `rm` runs
      let preferenceWhenSourceRemoved: string | undefined;
      const realRm = fs.rm.bind(fs);
      const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
        if (path === defaultBaseDir()) {
          preferenceWhenSourceRemoved = mocks.preferences.dataHistoryFolder;
        }
        return await realRm(path, options);
      });
      try {
        await service.setDataHistoryFolderPath(newParent);
      } finally {
        rmSpy.mockRestore();
      }

      expect(preferenceWhenSourceRemoved).toBe(expectedTarget);
      await expect(fs.access(defaultBaseDir())).rejects.toThrow();
    });

    it('creates a fresh folder when there is no existing history', async () => {
      const service = await importService();
      const newParent = join(tempRoot, 'fresh-location');
      await fs.mkdir(newParent, { recursive: true });

      const result = await service.setDataHistoryFolderPath(newParent);

      expect(result).toBe(join(newParent, 'jetstream-data-history'));
      expect(mocks.preferences.dataHistoryFolder).toBe(result);
      await expect(fs.access(result)).resolves.toBeUndefined();
    });

    it('does NOT update the preference when the copy fails, and leaves the source intact', async () => {
      const service = await importService();
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('{}'),
      });

      // Make the target un-creatable: the chosen "folder" is actually a file, so
      // `<file>/jetstream-data-history` cannot be written (ENOTDIR)
      const bogusParent = join(tempRoot, 'not-a-folder');
      await fs.writeFile(bogusParent, 'file, not a directory');

      await expect(service.setDataHistoryFolderPath(bogusParent)).rejects.toThrow();

      expect(mocks.preferences.dataHistoryFolder).toBeUndefined();
      const original = await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_a', 'manifest.json'), 'utf8');
      expect(original).toBe('{}');
    });

    it('keeps the current folder and drops the copy when the preference cannot be saved', async () => {
      const service = await importService();
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('{}'),
      });
      const newParent = join(tempRoot, 'unsaved-location');
      await fs.mkdir(newParent, { recursive: true });
      mocks.saveDataHistoryFolderPreference.mockImplementation(() => {
        throw new Error('ENOSPC: no space left on device');
      });

      await expect(service.setDataHistoryFolderPath(newParent)).rejects.toThrow(/ENOSPC/);

      expect(await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_a', 'manifest.json'), 'utf8')).toBe('{}');
      await expect(fs.access(join(newParent, 'jetstream-data-history'))).rejects.toThrow();
    });

    it('never deletes a pre-existing target folder when the copy fails', async () => {
      const service = await importService();
      // The container's top level is the scope dir, so that is where the collision has to be:
      // source has it as a DIRECTORY, the pre-existing target as a FILE, and fs.cp cannot
      // overwrite a file with a directory — so the copy fails midway
      await service.handleDataHistoryOp({ op: 'write-file', path: 'x/dh_a/manifest.json', gzip: false, bytes: TEXT_ENCODER.encode('{}') });
      const newParent = join(tempRoot, 'occupied-location');
      const preExistingTarget = join(newParent, 'jetstream-data-history');
      await fs.mkdir(preExistingTarget, { recursive: true });
      await fs.writeFile(join(preExistingTarget, SPEC_SCOPE_DIR), 'pre-existing user data');

      await expect(service.setDataHistoryFolderPath(newParent)).rejects.toThrow();

      expect(mocks.preferences.dataHistoryFolder).toBeUndefined();
      // The pre-existing target folder and its content must survive the failed attempt
      const preserved = await fs.readFile(join(preExistingTarget, SPEC_SCOPE_DIR), 'utf8');
      expect(preserved).toBe('pre-existing user data');
    });

    it('rejects relocation while a history file is being written, then allows it after close', async () => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_a/results.csv', gzip: false })) as {
        streamId: number;
      };
      const newParent = join(tempRoot, 'while-writing');
      await fs.mkdir(newParent, { recursive: true });

      await expect(service.setDataHistoryFolderPath(newParent)).rejects.toThrow(/while history files are being written/);
      expect(mocks.preferences.dataHistoryFolder).toBeUndefined();

      await service.handleDataHistoryOp({ op: 'stream-close', streamId });
      await expect(service.setDataHistoryFolderPath(newParent)).resolves.toBe(join(newParent, 'jetstream-data-history'));
    });

    it.each([true, false])('counts a closing file as being written until it is complete (gzip: %s)', async (gzip) => {
      const service = await importService();
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_a/results.csv', gzip })) as {
        streamId: number;
      };
      await service.handleDataHistoryOp({ op: 'stream-write', streamId, bytes: TEXT_ENCODER.encode('001,true') });
      const newParent = join(tempRoot, 'while-closing');
      await fs.mkdir(newParent, { recursive: true });

      const closing = service.handleDataHistoryOp({ op: 'stream-close', streamId });

      await expect(service.setDataHistoryFolderPath(newParent)).rejects.toThrow(/while history files are being written/);
      await closing;
      await expect(service.setDataHistoryFolderPath(newParent)).resolves.toBe(join(newParent, 'jetstream-data-history'));
    });

    it('rejects a relative or empty folder path', async () => {
      const service = await importService();
      await expect(service.setDataHistoryFolderPath('relative/path')).rejects.toThrow(/absolute path/);
      await expect(service.setDataHistoryFolderPath('')).rejects.toThrow(/absolute path/);
      await expect(service.setDataHistoryFolderPath('   ')).rejects.toThrow(/absolute path/);
    });

    it('rejects new writes while the relocation copy is in progress', async () => {
      const service = await importService();
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_a/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('{}'),
      });

      // Hold the copy open so the relocation window is deterministic instead of racing a real copy
      let releaseCopy: () => void = () => undefined;
      const originalCp = fs.cp.bind(fs);
      const cpSpy = vi.spyOn(fs, 'cp').mockImplementation(async (...args) => {
        await new Promise<void>((resolvePromise) => {
          releaseCopy = resolvePromise;
        });
        return originalCp(...(args as Parameters<typeof fs.cp>));
      });

      const newParent = join(tempRoot, 'slow-copy');
      await fs.mkdir(newParent, { recursive: true });
      const relocation = service.setDataHistoryFolderPath(newParent);
      await vi.waitFor(() => expect(cpSpy).toHaveBeenCalled());

      await expect(service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_b/results.csv', gzip: false })).rejects.toThrow(
        /being moved/,
      );
      await expect(
        service.handleDataHistoryOp({ op: 'write-file', path: 'org-1/dh_c/manifest.json', gzip: false, bytes: TEXT_ENCODER.encode('{}') }),
      ).rejects.toThrow(/being moved/);
      await expect(service.handleDataHistoryOp({ op: 'delete-dir', path: 'org-1/dh_a' })).rejects.toThrow(/being moved/);

      releaseCopy();
      await expect(relocation).resolves.toBe(join(newParent, 'jetstream-data-history'));
      cpSpy.mockRestore();

      // Writes work again once the relocation settles (now landing in the new folder)
      const { streamId } = (await service.handleDataHistoryOp({ op: 'open-stream', path: 'org-1/dh_b/results.csv', gzip: false })) as {
        streamId: number;
      };
      await service.handleDataHistoryOp({ op: 'stream-close', streamId });
    });

    it('is a no-op when the target resolves to the current folder', async () => {
      const service = await importService();
      mocks.preferences.dataHistoryFolder = join(tempRoot, 'existing', 'jetstream-data-history');
      const result = await service.setDataHistoryFolderPath(join(tempRoot, 'existing'));
      expect(result).toBe(mocks.preferences.dataHistoryFolder);
    });

    it('rejects a target inside the current history folder', async () => {
      const service = await importService();
      await expect(service.setDataHistoryFolderPath(defaultBaseDir())).rejects.toThrow(/cannot be inside the current one/);
    });
  });

  // ────────────────────────────────────────────────
  // per-user scoping
  // ────────────────────────────────────────────────
  describe('per-user scoping', () => {
    const WRITE_A = {
      op: 'write-file',
      path: 'org-1/dh_a/manifest.json',
      gzip: false,
      bytes: TEXT_ENCODER.encode('{"user":"a"}'),
    } as const;

    it('refuses every path op until a user is bound', async () => {
      const service = await import('../data-history-file.service');
      await expect(service.handleDataHistoryOp(WRITE_A, CONTEXT)).rejects.toThrow(/not been initialized for a user/);
    });

    it('derives the scope from the signed-in user, never from the request', async () => {
      const service = await importService();
      await service.handleDataHistoryOp(WRITE_A);
      // The file landed under the directory derived from app data — `scopedBaseDir()` IS that derivation
      const written = await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_a', 'manifest.json'), 'utf8');
      expect(written).toBe('{"user":"a"}');
      expect(SPEC_SCOPE_DIR).toMatch(/^u-[0-9a-f]{16}$/);
    });

    it('rejects an init whose renderer scope names a different user, and binds nothing', async () => {
      const service = await import('../data-history-file.service');
      for (const scopeDir of [OTHER_SCOPE_DIR, '../..', 'a/b', '', undefined]) {
        await expect(service.handleDataHistoryOp({ op: 'init', scopeDir: scopeDir as string }, CONTEXT)).rejects.toThrow(
          /does not match the signed-in user/,
        );
      }
      await expect(service.handleDataHistoryOp(WRITE_A, CONTEXT)).rejects.toThrow(/not been initialized for a user/);
      // Nothing was created for the directory the renderer asked for
      await expect(fs.access(join(defaultBaseDir(), OTHER_SCOPE_DIR))).rejects.toThrow();
    });

    it('refuses init and every op when no user is signed in', async () => {
      signIn(null);
      const service = await import('../data-history-file.service');
      await expect(service.handleDataHistoryOp({ op: 'init', scopeDir: SPEC_SCOPE_DIR }, CONTEXT)).rejects.toThrow(
        /requires a signed-in user/,
      );
      await expect(service.handleDataHistoryOp(WRITE_A, CONTEXT)).rejects.toThrow(/requires a signed-in user/);
      await expect(service.handleDataHistoryOp({ op: 'list-entry-dirs' }, CONTEXT)).rejects.toThrow(/requires a signed-in user/);
    });

    it('refuses every op once the scope is cleared (logout), until a fresh init', async () => {
      const service = await importService();
      await service.handleDataHistoryOp(WRITE_A);

      await service.clearDataHistoryScope();
      await expect(service.handleDataHistoryOp(WRITE_A)).rejects.toThrow(/not been initialized for a user/);
      await expect(service.handleDataHistoryOp({ op: 'read-file', path: 'org-1/dh_a/manifest.json', gunzip: false })).rejects.toThrow(
        /not been initialized for a user/,
      );

      await service.handleDataHistoryOp({ op: 'init', scopeDir: SPEC_SCOPE_DIR });
      const bytes = (await service.handleDataHistoryOp({ op: 'read-file', path: 'org-1/dh_a/manifest.json', gunzip: false })) as Uint8Array;
      expect(new TextDecoder().decode(bytes)).toBe('{"user":"a"}');
    });

    it('clearing the scope tears down every open stream, whichever window owns it', async () => {
      const service = await importService();
      const { streamId: streamA } = (await service.handleDataHistoryOp(
        { op: 'open-stream', path: 'org-1/dh_a/input.csv', gzip: false },
        { senderId: 1 },
      )) as { streamId: number };
      const { streamId: streamB } = (await service.handleDataHistoryOp(
        { op: 'open-stream', path: 'org-1/dh_b/input.csv', gzip: false },
        { senderId: 2 },
      )) as { streamId: number };

      await service.clearDataHistoryScope();

      await service.handleDataHistoryOp({ op: 'init', scopeDir: SPEC_SCOPE_DIR });
      await expect(service.handleDataHistoryOp({ op: 'stream-close', streamId: streamA }, { senderId: 1 })).rejects.toThrow(
        /Unknown streamId/,
      );
      await expect(service.handleDataHistoryOp({ op: 'stream-close', streamId: streamB }, { senderId: 2 })).rejects.toThrow(
        /Unknown streamId/,
      );
      await expect(fs.access(join(scopedBaseDir(), 'org-1', 'dh_a', 'input.csv'))).rejects.toThrow();
      await expect(fs.access(join(scopedBaseDir(), 'org-1', 'dh_b', 'input.csv'))).rejects.toThrow();
    });

    it('a stale binding stops resolving the moment the signed-in user changes', async () => {
      const service = await importService();
      await service.handleDataHistoryOp(WRITE_A);

      signIn(OTHER_USER_ID);
      await expect(service.handleDataHistoryOp({ op: 'list-entry-dirs' })).rejects.toThrow(/not been initialized for a user/);
      // The previous user's scope cannot be re-bound by replaying their init either
      await expect(service.handleDataHistoryOp({ op: 'init', scopeDir: SPEC_SCOPE_DIR })).rejects.toThrow(
        /does not match the signed-in user/,
      );
    });

    it('keeps two accounts on one machine in separate trees', async () => {
      const service = await importService();
      await service.handleDataHistoryOp(WRITE_A);

      // The second account signs in — on desktop this follows an app reload, so the same module
      // is simply re-initialized for the new user
      signIn(OTHER_USER_ID);
      await service.handleDataHistoryOp({ op: 'init', scopeDir: OTHER_SCOPE_DIR });
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_b/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('{"user":"b"}'),
      });

      // `reindex` imports whatever this returns, so it must never surface the other account
      expect(await service.handleDataHistoryOp({ op: 'list-entry-dirs' })).toEqual({ dirs: [{ orgFolder: 'org-1', entryKey: 'dh_b' }] });
      await expect(service.handleDataHistoryOp({ op: 'read-file', path: 'org-1/dh_a/manifest.json', gunzip: false })).rejects.toThrow();

      // The first account's files are untouched on disk and still readable once it signs back in
      signIn(SPEC_USER_ID);
      await service.handleDataHistoryOp({ op: 'init', scopeDir: SPEC_SCOPE_DIR });
      const bytes = (await service.handleDataHistoryOp({ op: 'read-file', path: 'org-1/dh_a/manifest.json', gunzip: false })) as Uint8Array;
      expect(new TextDecoder().decode(bytes)).toBe('{"user":"a"}');
    });

    it('deleting an entry dir cannot reach another account, which is what the retention sweep does', async () => {
      const service = await importService();
      await service.handleDataHistoryOp({
        op: 'write-file',
        path: 'org-1/dh_shared/manifest.json',
        gzip: false,
        bytes: TEXT_ENCODER.encode('{"user":"a"}'),
      });

      signIn(OTHER_USER_ID);
      await service.handleDataHistoryOp({ op: 'init', scopeDir: OTHER_SCOPE_DIR });
      await service.handleDataHistoryOp({ op: 'delete-dir', path: 'org-1/dh_shared' });

      const survived = await fs.readFile(join(scopedBaseDir(), 'org-1', 'dh_shared', 'manifest.json'), 'utf8');
      expect(survived).toBe('{"user":"a"}');
    });
  });
});
