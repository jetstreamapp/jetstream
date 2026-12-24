import { DownloadFileResult, DownloadZipProgress } from '@jetstream/desktop/types';
import { ApiConnection, BinaryFileDownload } from '@jetstream/salesforce-api';
import { getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { Maybe } from '@jetstream/types';
import { app, dialog, WebContents } from 'electron';
import logger from 'electron-log';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { link, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import {
  getCandidateFilePaths,
  MAX_FILE_NAME_BYTES,
  releaseDownloadPath,
  truncateToByteLength,
  tryClaimDownloadPath,
} from '../utils/download-path.utils';
import { registerOpenableFile } from '../utils/openable-file-registry';
import { markDownloadCompleted, toSafeDownloadFileName } from '../utils/utils';
import { DownloadProgress, startDownloadProgress } from './download-progress.service';
import { AccountScope, captureAccountScope, getUserPreferences, isAccountScopeCurrent } from './persistence.service';

interface DownloadTarget {
  filePath: string;
  /** True when the user picked the path in a save dialog, which already confirmed replacing an existing file */
  overwrite: boolean;
}

function emitProgress(sender: Maybe<WebContents>, progress: DownloadZipProgress) {
  // The download carries on after its window is closed, and sending to a closed window throws
  if (sender && !sender.isDestroyed()) {
    sender.send('download-progress', progress);
  }
}

/**
 * Finishes a download that has been written to `downloadPath`: adds it to the recent files and lets the renderer
 * ask to open or reveal exactly this file (see `openable-file-registry`).
 *
 * A download can outlive the session that started it (sign-out, or another account signing in while it streams).
 * The file is on disk either way, but the account that is signed in now did not ask for it, so it is neither
 * listed in their recent files nor made openable by them.
 */
function finalizeDownload(downloadPath: string, startedForScope: AccountScope): string {
  if (!isAccountScopeCurrent(startedForScope)) {
    logger.warn('A download finished after its session ended - it was saved but not offered to the current session');
    return resolve(downloadPath);
  }
  markDownloadCompleted(downloadPath);
  return registerOpenableFile(downloadPath);
}

function isFileExistsError(ex: unknown) {
  return (ex as NodeJS.ErrnoException)?.code === 'EEXIST';
}

/**
 * Create `targetPath` with the contents of `sourcePath`, failing with EEXIST instead of replacing an existing file
 */
async function copyToNewPath(sourcePath: string, targetPath: string) {
  try {
    await link(sourcePath, targetPath);
    return;
  } catch (ex) {
    if (isFileExistsError(ex)) {
      throw ex;
    }
    // Some file systems (e.g. FAT/exFAT drives) do not support hard links - fall back to an exclusive copy
  }
  // Created exclusively (`wx`) before copying, so a failed copy only ever removes a file this download created
  const targetFile = await open(targetPath, 'wx');
  try {
    await pipeline(createReadStream(sourcePath), targetFile.createWriteStream());
  } catch (ex) {
    await rm(targetPath, { force: true }).catch(() => undefined);
    throw ex;
  }
}

/**
 * `<name>.<id>.partial` next to the destination, with the name shortened if needed so the temporary file name
 * stays within the 255 byte limit most file systems have (the destination name itself may already be close to it)
 */
function getTempFilePath(filePath: string) {
  const suffix = `.${randomUUID().slice(0, 8)}.partial`;
  const name = truncateToByteLength(basename(filePath), MAX_FILE_NAME_BYTES - Buffer.byteLength(suffix));
  return join(dirname(filePath), `${name}${suffix}`);
}

/**
 * Move a completed download into place without replacing an existing file, adding " (1)", " (2)", ... to the name
 * like a browser does. Each name is claimed exclusively, so two downloads finishing together never get the same one.
 */
async function moveToAvailablePath(tempFilePath: string, filePath: string): Promise<string> {
  for (const candidatePath of getCandidateFilePaths(filePath)) {
    // Claimed before the copy starts so a Chromium download (`will-download`) can't pick the name while the file is
    // not on disk yet. Skipped if a Chromium download in progress already claimed it.
    if (!tryClaimDownloadPath(candidatePath)) {
      continue;
    }
    try {
      await copyToNewPath(tempFilePath, candidatePath);
      await rm(tempFilePath, { force: true });
      return candidatePath;
    } catch (ex) {
      if (!isFileExistsError(ex)) {
        throw ex;
      }
    } finally {
      // the file is on disk now (or the copy failed), so the claim is no longer needed
      releaseDownloadPath(candidatePath);
    }
  }
  throw new Error(`Unable to find an available file name for ${basename(filePath)}`);
}

/**
 * Write a download to a temporary `.partial` file next to the destination and move it into place once complete,
 * so a file under the real name is always complete - it can't be opened half written, and a failed download only
 * ever removes its own temporary file.
 *
 * @returns the path the file was saved to, which has a number added if the name was taken and `overwrite` is false
 */
async function writeDownloadToFile(source: Readable, { filePath, overwrite }: DownloadTarget): Promise<string> {
  const tempFilePath = getTempFilePath(filePath);
  try {
    await pipeline(source, createWriteStream(tempFilePath));
    if (overwrite) {
      await rename(tempFilePath, filePath);
      return filePath;
    }
    return await moveToAvailablePath(tempFilePath, filePath);
  } catch (ex) {
    await rm(tempFilePath, { force: true }).catch((removeError) => {
      logger.warn('Unable to remove partial download', getErrorMessageAndStackObj(removeError));
    });
    throw ex;
  }
}

/**
 * Downloads multiple binary files from Salesforce and zips them directly to disk
 * Shows progress to the user and saves to the user's configured download location
 */
export async function downloadAndZipFilesToDisk(
  jetstreamConn: ApiConnection,
  files: BinaryFileDownload[],
  zipFileName: string,
  jobId: string,
  startedForScope: AccountScope,
  sender?: Maybe<WebContents>,
): Promise<DownloadFileResult> {
  let iconProgress: Maybe<DownloadProgress>;
  try {
    // Get download location from user preferences or prompt user
    const downloadPreferences = getUserPreferences().fileDownload;
    let downloadTarget: DownloadTarget;

    const safeZipFileName = toSafeDownloadFileName(zipFileName);
    if (
      downloadPreferences?.omitPrompt &&
      downloadPreferences?.downloadPath &&
      existsSync(downloadPreferences.downloadPath) &&
      safeZipFileName
    ) {
      downloadTarget = { filePath: join(downloadPreferences.downloadPath, safeZipFileName), overwrite: false };
    } else {
      const defaultPath = app.getPath('downloads');
      const result = await dialog.showSaveDialog({
        title: 'Save Zip File',
        defaultPath: join(defaultPath, zipFileName),
        filters: [{ name: 'Zip Files', extensions: ['zip'] }],
      });

      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true, error: 'Download canceled by user' };
      }

      downloadTarget = { filePath: result.filePath, overwrite: true };
    }

    // Started before the zip is prepared so the icon shows activity right away - indeterminate until the size is known
    iconProgress = startDownloadProgress(sender);

    // Use the downloadAndZipFiles method from the salesforce-api library
    const zipResult = await jetstreamConn.binary.downloadAndZipFiles(files, zipFileName, true);

    // Track progress
    let bytesDownloaded = 0;
    const totalBytes = Number(zipResult.size);
    let currentFileIndex = 0;
    iconProgress.update(0, totalBytes);

    // Convert web stream to Node.js readable stream
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nodeStream = Readable.fromWeb(zipResult.stream as any);

    // Track progress as chunks are written
    nodeStream.on('data', (chunk: Buffer) => {
      bytesDownloaded += chunk.length;
      iconProgress?.update(bytesDownloaded);
      const percentComplete = Math.round((bytesDownloaded / totalBytes) * 100);

      // Estimate current file (this is approximate since we don't know exact boundaries)
      const estimatedCurrentFile = Math.min(Math.floor((bytesDownloaded / totalBytes) * files.length), files.length - 1);

      if (estimatedCurrentFile !== currentFileIndex) {
        currentFileIndex = estimatedCurrentFile;
      }

      // Send progress update to renderer
      emitProgress(sender, {
        currentFile: currentFileIndex + 1,
        totalFiles: files.length,
        fileName: files[currentFileIndex]?.fileName || zipFileName,
        bytesDownloaded,
        totalBytes,
        percentComplete,
        jobId,
      });
    });

    const downloadPath = await writeDownloadToFile(nodeStream, downloadTarget);

    logger.info(`Zip file downloaded successfully: ${downloadPath}`);
    return { success: true, filePath: finalizeDownload(downloadPath, startedForScope) };
  } catch (error) {
    logger.error('Error downloading and zipping files', getErrorMessageAndStackObj(error));
    return {
      success: false,
      error: error instanceof Error ? error.message : 'An unknown error occurred',
    };
  } finally {
    iconProgress?.finish();
  }
}

export async function downloadBulkApiFileAndSaveToDisk({
  jetstreamConn,
  fileName,
  jobId,
  batchId,
  isQuery,
  type,
  sender,
}: {
  jetstreamConn: ApiConnection;
  fileName: string;
  jobId: string;
  batchId: string;
  isQuery: boolean;
  type: 'request' | 'result';
  /** The window that requested the download, which shows the progress on its app icon */
  sender?: Maybe<WebContents>;
}): Promise<DownloadFileResult> {
  let iconProgress: Maybe<DownloadProgress>;
  const startedForScope = captureAccountScope();
  try {
    // Get download location from user preferences or prompt user
    const downloadPreferences = getUserPreferences().fileDownload;
    let downloadTarget: DownloadTarget;

    const safeFileName = toSafeDownloadFileName(fileName);
    if (
      downloadPreferences?.omitPrompt &&
      downloadPreferences?.downloadPath &&
      existsSync(downloadPreferences.downloadPath) &&
      safeFileName
    ) {
      downloadTarget = { filePath: join(downloadPreferences.downloadPath, safeFileName), overwrite: false };
    } else {
      const defaultPath = app.getPath('downloads');
      const result = await dialog.showSaveDialog({
        title: 'Save File',
        defaultPath: join(defaultPath, fileName),
      });

      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true, error: 'Download canceled by user' };
      }

      downloadTarget = { filePath: result.filePath, overwrite: true };
    }

    // The results are streamed and concatenated across result sets, so the size is never known up front
    iconProgress = startDownloadProgress(sender);

    const results = isQuery
      ? await jetstreamConn.bulk.downloadQueryResults(jobId, batchId)
      : await jetstreamConn.bulk.downloadRecords(jobId, batchId, type);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nodeStream = Readable.fromWeb(results as any);
    let bytesDownloaded = 0;
    nodeStream.on('data', (chunk: Buffer) => {
      bytesDownloaded += chunk.length;
      iconProgress?.update(bytesDownloaded);
    });
    const downloadPath = await writeDownloadToFile(nodeStream, downloadTarget);

    logger.info(`File downloaded successfully: ${downloadPath}`);
    return { success: true, filePath: finalizeDownload(downloadPath, startedForScope) };
  } catch (error) {
    logger.error('Error downloading and zipping files', getErrorMessageAndStackObj(error));
    return {
      success: false,
      error: error instanceof Error ? error.message : 'An unknown error occurred',
    };
  } finally {
    iconProgress?.finish();
  }
}
