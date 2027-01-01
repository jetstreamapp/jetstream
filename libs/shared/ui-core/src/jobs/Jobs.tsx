/* eslint-disable @typescript-eslint/no-explicit-any */
/// <reference types="gapi.auth2" />
import { css } from '@emotion/react';
import { DownloadFileResult } from '@jetstream/desktop/types';
import { logger } from '@jetstream/shared/client-logger';
import { fileExtToGoogleDriveMimeType, fileExtToMimeType, JOB_CANCELED_ERROR_MESSAGE, MIME_TYPES } from '@jetstream/shared/constants';
import { googleUploadFile } from '@jetstream/shared/data';
import {
  formatNumber,
  getExternalGoogleAccessToken,
  isBrowserExtension,
  isCanvasApp,
  isDesktop,
  saveFile,
  tracker,
  useBrowserNotifications,
  useObservable,
} from '@jetstream/shared/ui-utils';
import { getErrorMessage, pluralizeFromNumber, pluralizeIfMultiple } from '@jetstream/shared/utils';
import {
  AsyncJob,
  AsyncJobNew,
  AsyncJobProgress,
  AsyncJobType,
  AsyncJobWorkerMessagePayload,
  AsyncJobWorkerMessageResponse,
  BulkDownloadJob,
  ErrorResult,
  FileExtAllTypes,
  FileExtCsvXLSX,
  Maybe,
  MimeType,
  RecordResult,
  UploadToGoogleJob,
  WorkerMessage,
} from '@jetstream/types';
import { Icon, Popover, PopoverRef } from '@jetstream/ui';
import { applicationCookieState } from '@jetstream/ui/app-state';
import classNames from 'classnames';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import uniqueId from 'lodash/uniqueId';
import { FunctionComponent, useCallback, useEffect, useRef } from 'react';
import { filter } from 'rxjs/operators';
import { fromJetstreamEvents } from '../jetstream-events';
import Job from './Job';
import JobPlaceholder from './JobPlaceholder';
import { jobsState, jobsUnreadState, selectActiveJobCount, selectJobs } from './jobs.state';
import { WorkerAdapter } from './JobWorker';

export interface WorkerCompatibleShim {
  postMessage: (message: WorkerMessage<AsyncJobType, AsyncJobWorkerMessagePayload>) => void;
  onmessage?: (event: { data: WorkerMessage<AsyncJobType, AsyncJobWorkerMessageResponse> }) => void;
}

const jobsWorker = new WorkerAdapter();

/** Get Google access token from either external store (desktop/extension/canvas) or gapi client */
function getGoogleAccessToken(): string | undefined {
  if (isDesktop() || isBrowserExtension() || isCanvasApp()) {
    return getExternalGoogleAccessToken()?.accessToken ?? undefined;
  }
  return gapi?.client?.getToken()?.access_token;
}

/**
 * Downloads are the one job type where the browser itself is regularly the limit - a standard download builds
 * the whole file as a single string and throws `RangeError: Invalid string length` past ~512MB. The jobs popover
 * only ever shows the raw message, so report the inputs needed to tell a browser limit apart from a Salesforce
 * failure. The SOQL and the records themselves are deliberately left out.
 *
 * Cancelling from the jobs popover settles the job through this same failure path, so it is filtered out here -
 * it is a user decision, not something to investigate, and long downloads get cancelled often enough that it was
 * the single noisiest pattern in the error tracker.
 */
function trackDownloadFailure(job: AsyncJob, errorMessage: string) {
  if (errorMessage === JOB_CANCELED_ERROR_MESSAGE) {
    return;
  }
  const { fileFormat, sObject, totalRecordCount, fields, useBulkApi, includeSubquery, isTooling } = (job.meta ||
    {}) as Partial<BulkDownloadJob>;
  tracker.error('Bulk download job failed', new Error(errorMessage), {
    fileFormat,
    sObject,
    totalRecordCount,
    fieldCount: fields?.length,
    useBulkApi,
    includeSubquery,
    isTooling,
  });
}

export const Jobs: FunctionComponent = () => {
  const popoverRef = useRef<PopoverRef>(null);
  const isOpen = useRef<boolean>(false);
  const [{ serverUrl, defaultApiVersion }] = useAtom(applicationCookieState);
  const setJobs = useSetAtom(jobsState);
  const jobsUnread = useAtomValue(jobsUnreadState);
  const [jobs, setJobsArr] = useAtom(selectJobs);
  const activeJobCount = useAtomValue(selectActiveJobCount);
  const newJobsToProcess = useObservable(
    fromJetstreamEvents.getObservable('newJob').pipe(filter((ev) => Array.isArray(ev) && ev.length > 0)),
  ) as AsyncJobNew[];
  const { notifyUser } = useBrowserNotifications(serverUrl);

  // Listen for desktop download progress events
  useEffect(() => {
    if (window.electronAPI?.onDownloadProgress) {
      const handleProgress = (progress: {
        currentFile: number;
        totalFiles: number;
        fileName: string;
        percentComplete: number;
        jobId: string;
      }) => {
        // Find the active desktop file download job and update its progress
        setJobs((prevJobs) => {
          const activeDesktopJob = Object.values(prevJobs).find(({ id: jobId }) => jobId === progress.jobId);
          if (activeDesktopJob) {
            return {
              ...prevJobs,
              [activeDesktopJob.id]: {
                ...activeDesktopJob,
                lastActivity: new Date(),
                progress: {
                  current: progress.currentFile,
                  total: progress.totalFiles,
                  percent: progress.percentComplete,
                  label: `Downloading: ${progress.fileName}`,
                },
                statusMessage: `Downloading file ${progress.currentFile} of ${progress.totalFiles}`,
              },
            };
          }
          return prevJobs;
        });
      };
      const unsubscribe = window.electronAPI.onDownloadProgress(handleProgress);
      return () => {
        if (typeof unsubscribe === 'function') {
          unsubscribe();
        }
      };
    }
  }, [setJobs]);

  useEffect(() => {
    if (!!jobsWorker && newJobsToProcess && newJobsToProcess.length > 0) {
      const newJobs = newJobsToProcess.map((job): AsyncJob<unknown> => ({
        ...job,
        id: uniqueId(job.type),
        started: new Date(),
        finished: new Date(),
        lastActivity: new Date(),
        status: 'in-progress',
      }));
      // Must happen before posting: a job can finish synchronously within postMessage, and its result must not be overwritten
      setJobs((prevJobs) => ({ ...Object.fromEntries(newJobs.map((job) => [job.id, job])), ...prevJobs }));
      newJobs.forEach((job) => {
        jobsWorker.postMessage({
          name: job.type,
          data: {
            job: { ...job },
            org: job.org,
            apiVersion: defaultApiVersion,
          },
        });
      });
      setTimeout(() => popoverRef.current?.open());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newJobsToProcess]);

  const uploadToGoogleDrive = useCallback(
    ({
      newJob,
      fileName,
      googleFolder,
      fileData,
      fileType,
      warning,
    }: {
      newJob: AsyncJob<any>;
      fileName: string;
      googleFolder: Maybe<string>;
      fileData: any;
      fileType: FileExtCsvXLSX | 'zip';
      /** A sentence to keep on the job's status whatever the upload outcome, e.g. that cells were truncated */
      warning?: string;
    }) => {
      const accessToken = getGoogleAccessToken();
      if (!accessToken) {
        handleGoogleUploadFailure({ fileData, fileName, fileType, warning }, newJob);
        setJobs((prevJobs) => ({
          ...prevJobs,
          [newJob.id]: {
            ...newJob,
            finished: new Date(),
            lastActivity: new Date(),
          },
        }));
        return Promise.resolve();
      }
      return googleUploadFile(
        accessToken,
        {
          fileMimeType: fileType === 'xlsx' ? MIME_TYPES.XLSX_OPEN_OFFICE : fileExtToMimeType[fileType].replace(';charset=utf-8', ''),
          filename: fileName,
          folderId: googleFolder,
          fileData,
        },
        fileExtToGoogleDriveMimeType[fileType],
      )
        .then(({ webViewLink }) => {
          newJob.results = webViewLink;
        })
        .catch((err) => {
          handleGoogleUploadFailure({ fileData, fileName, fileType, warning }, newJob);
          tracker.error('Error saving to Google Drive', err);
        })
        .finally(() => {
          setJobs((prevJobs) => ({
            ...prevJobs,
            [newJob.id]: {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
            },
          }));
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const handleEvent = useCallback(({ name, data, error }: WorkerMessage<AsyncJobType, AsyncJobWorkerMessageResponse>) => {
    logger.info('[WORKER EVENT]', { name, data, error });
    switch (name) {
      case 'BulkDelete': {
        try {
          let newJob = { ...data.job };
          if (error) {
            newJob = {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
              status: 'failed',
              statusMessage: error,
            };
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
            notifyUser(`Delete records failed`, { body: newJob.statusMessage, tag: 'BulkDelete' });
          } else {
            const results: RecordResult[] = Array.isArray(data.results) ? data.results : [data.results];
            const firstErrorRec = results.filter((record) => !record.success) as ErrorResult[];

            newJob = {
              ...newJob,
              results,
              finished: new Date(),
              lastActivity: new Date(),
              status: firstErrorRec.length ? 'failed' : 'success',
              statusMessage: firstErrorRec.length
                ? `${firstErrorRec.length} ${pluralizeIfMultiple('Error', firstErrorRec)} - ${
                    firstErrorRec[0]?.errors[0]?.message || 'An unknown error occurred'
                  }`
                : `${results.length.toLocaleString()} ${pluralizeIfMultiple('record', results)} deleted successfully`,
            };
            notifyUser(`Delete records finished`, { body: newJob.statusMessage, tag: 'BulkDelete' });
          }
          setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
        } catch (ex) {
          // TODO:
          logger.error('[ERROR][JOB] Error processing job results', ex);
        }
        break;
      }
      case 'BulkUndelete': {
        try {
          let newJob = { ...data.job };
          if (error) {
            newJob = {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
              status: 'failed',
              statusMessage: error,
            };
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
            notifyUser(`Restore records failed`, { body: newJob.statusMessage, tag: 'BulkUndelete' });
          } else {
            const results: RecordResult[] = Array.isArray(data.results) ? data.results : [data.results];
            const firstErrorRec = results.filter((record) => !record.success) as ErrorResult[];

            newJob = {
              ...newJob,
              results,
              finished: new Date(),
              lastActivity: new Date(),
              status: firstErrorRec.length ? 'failed' : 'success',
              statusMessage: firstErrorRec.length
                ? `${firstErrorRec.length} ${pluralizeIfMultiple('Error', firstErrorRec)} - ${
                    firstErrorRec[0]?.errors[0]?.message || 'An unknown error occurred'
                  }`
                : `${results.length.toLocaleString()} ${pluralizeIfMultiple('record', results)} restored successfully`,
            };
            notifyUser(`Restore records finished`, { body: newJob.statusMessage, tag: 'BulkUndelete' });
          }
          setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
        } catch (ex) {
          // TODO:
          logger.error('[ERROR][JOB] Error processing job results', ex);
        }
        break;
      }
      case 'BulkDownload': {
        try {
          let newJob = { ...data.job };
          if (error) {
            newJob = {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
              status: 'failed',
              statusMessage: error,
            };
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
            notifyUser(`Download records failed`, { body: newJob.statusMessage, tag: 'BulkDownload' });
            trackDownloadFailure(newJob, error);
          } else if (data.lastActivityUpdate) {
            const progress = (data.results as { progress?: AsyncJobProgress } | undefined)?.progress;
            newJob = {
              ...newJob,
              lastActivity: new Date(),
              ...(progress ? { status: 'in-progress', statusMessage: progress.label, progress } : {}),
            };
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
          } else {
            const { fileData, useBulkApi, fileFormat, results, googleFolder, truncatedCells, savedToFile } = data.results as {
              fileData: any;
              useBulkApi?: boolean;
              mimeType: MimeType;
              fileFormat: string;
              results?: string;
              googleFolder?: string;
              /** Cells the spreadsheet writer had to shorten to stay inside Excel's per-cell limit */
              truncatedCells?: number;
              /** The job wrote the file itself, so there is nothing left to save here */
              savedToFile?: boolean;
            };
            let { fileName, mimeType } = data.results as { fileName: string; mimeType: MimeType };

            // The download still succeeded, but the file is not a faithful copy - a background job has no other way to say so
            const truncationWarning = truncatedCells
              ? ` ${formatNumber(truncatedCells)} ${pluralizeFromNumber('value', truncatedCells)} exceeded Excel's cell limit and ${
                  truncatedCells === 1 ? 'was' : 'were'
                } truncated.`
              : '';

            newJob = {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
              status: truncationWarning ? 'finished-warning' : 'success',
              statusMessage: `Records downloaded successfully.${truncationWarning}`,
              progress: undefined,
            };
            if (savedToFile) {
              setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
              notifyUser(`Download records finished`, { tag: 'BulkDownload' });
            } else if (useBulkApi) {
              if (results) {
                if (fileFormat === 'gdrive' && getGoogleAccessToken()) {
                  fetch(results)
                    .then(async (response) => {
                      if (!response.ok || !response.body) {
                        throw new Error('Failed to download file from Salesforce');
                      }
                      return response.text();
                    })
                    .then((response) => {
                      setJobs((prevJobs) => ({
                        ...prevJobs,
                        [newJob.id]: {
                          ...newJob,
                          lastActivity: new Date(),
                          status: 'in-progress',
                          statusMessage: 'Uploading file to Google',
                        },
                      }));
                      uploadToGoogleDrive({
                        fileData: response,
                        fileName,
                        googleFolder,
                        newJob,
                        fileType: 'csv',
                      });
                    })
                    .catch((error) => {
                      newJob = {
                        ...newJob,
                        finished: new Date(),
                        lastActivity: new Date(),
                        status: 'failed',
                        statusMessage: getErrorMessage(error),
                      };
                      setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
                      notifyUser(`Download records failed`, { body: newJob.statusMessage, tag: 'BulkDownload' });
                      trackDownloadFailure(newJob, getErrorMessage(error));
                    });
                } else {
                  fromJetstreamEvents.emit({
                    type: 'streamFileDownload',
                    payload: {
                      fileName,
                      link: results,
                      jobId: newJob.id,
                    },
                  });
                  setJobs((prevJobs) => ({
                    ...prevJobs,
                    [newJob.id]: {
                      ...newJob,
                      // the link is to a static download, so we don't show on desktop app
                      results: isDesktop() ? undefined : results,
                      finished: new Date(),
                      lastActivity: new Date(),
                    },
                  }));
                }
              } else {
                // TODO: handle error
              }
            } else if (fileFormat === 'gdrive' && getGoogleAccessToken()) {
              // show status of uploading to Google
              setJobs((prevJobs) => ({
                ...prevJobs,
                [newJob.id]: {
                  ...newJob,
                  lastActivity: new Date(),
                  status: 'in-progress',
                  statusMessage: 'Uploading file to Google',
                },
              }));

              newJob = {
                ...newJob,
                status: truncationWarning ? 'finished-warning' : 'success',
                statusMessage: `Saved to Google successfully.${truncationWarning}`,
              };

              uploadToGoogleDrive({ fileData, fileName, googleFolder, newJob, fileType: 'xlsx', warning: truncationWarning });
            } else {
              if (fileFormat === 'gdrive') {
                // Failed to upload to google, save locally
                mimeType = MIME_TYPES.XLSX;
                fileName = `${fileName}.xlsx`;
                newJob.statusMessage = `Saved to computer, saving to Google failed.${truncationWarning}`;
                newJob.status = 'finished-warning';
              }
              saveFile(fileData, fileName, mimeType);
              notifyUser(`Download records finished`, { tag: 'BulkDownload' });
              setJobs((prevJobs) => ({
                ...prevJobs,
                [newJob.id]: {
                  ...newJob,
                  finished: new Date(),
                  lastActivity: new Date(),
                },
              }));
            }
          }
        } catch (ex) {
          // TODO:
          logger.error('[ERROR][JOB] Error processing job results', ex);
        }
        break;
      }
      case 'UploadToGoogle': {
        try {
          // TODO: can we share code with bulk download?
          let newJob = { ...data.job };
          const { fileName, fileData, fileType, googleFolder } = data.results as UploadToGoogleJob;
          newJob = {
            ...newJob,
            lastActivity: new Date(),
            status: 'in-progress',
            statusMessage: 'Uploading file to Google',
          };
          setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));

          newJob = {
            ...newJob,
            status: 'success',
            statusMessage: 'Records downloaded and saved to Google successfully',
          };

          if (getGoogleAccessToken()) {
            uploadToGoogleDrive({ fileData, fileName, googleFolder, fileType, newJob });
          } else {
            handleGoogleUploadFailure({ fileData, fileName, fileType }, newJob);
            setJobs((prevJobs) => ({
              ...prevJobs,
              [newJob.id]: {
                ...newJob,
                finished: new Date(),
                lastActivity: new Date(),
              },
            }));
          }
        } catch (ex) {
          // TODO:
          logger.error('[ERROR][JOB] Error processing job results', ex);
        }
        break;
      }
      case 'RetrievePackageZip': {
        try {
          let newJob = { ...data.job };
          if (error) {
            newJob = {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
              status: 'failed',
              statusMessage: error,
            };
            notifyUser(`Package download failed`, { body: newJob.statusMessage, tag: 'RetrievePackageZip' });
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
          } else if (data.lastActivityUpdate) {
            newJob = {
              ...newJob,
              lastActivity: new Date(),
            };
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
          } else {
            const { fileData, mimeType, fileName, fileFormat, uploadToGoogle, googleFolder } = data.results as {
              fileData: ArrayBuffer;
              mimeType: MimeType;
              fileName: string;
              fileFormat: FileExtAllTypes;
              uploadToGoogle: boolean;
              googleFolder?: string;
            };

            if (!uploadToGoogle) {
              newJob = {
                ...newJob,
                finished: new Date(),
                lastActivity: new Date(),
                status: 'success',
                statusMessage: 'Package downloaded successfully',
              };

              saveFile(fileData, `${fileName}.${fileFormat}`, mimeType);
              notifyUser(`Package download finished`, { tag: 'RetrievePackageZip' });
              setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
            } else {
              newJob = {
                ...newJob,
                lastActivity: new Date(),
                status: 'in-progress',
                statusMessage: 'Uploading file to Google',
              };
              setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));

              newJob = {
                ...newJob,
                status: 'success',
                statusMessage: 'Package saved to Google successfully',
              };

              if (getGoogleAccessToken()) {
                const targetMimeType = (fileExtToGoogleDriveMimeType as any)[fileFormat];
                uploadToGoogleDrive({
                  fileData,
                  fileName: targetMimeType === MIME_TYPES.GSHEET ? fileName : `${fileName}.${fileFormat}`,
                  googleFolder,
                  newJob,
                  fileType: fileFormat as any,
                });
              } else {
                handleGoogleUploadFailure({ fileData, fileName, fileType: 'zip' }, newJob);
                setJobs((prevJobs) => ({
                  ...prevJobs,
                  [newJob.id]: {
                    ...newJob,
                    finished: new Date(),
                    lastActivity: new Date(),
                  },
                }));
              }
            }
          }
        } catch (ex) {
          // TODO:
          logger.error('[ERROR][JOB] Error processing job results', ex);
        }
        break;
      }
      case 'PermissionExportAnalysis':
      case 'FieldUsageAnalysis': {
        try {
          let newJob = { ...data.job };
          if (error) {
            newJob = {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
              status: 'failed',
              statusMessage: error,
            };
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
            notifyUser(`${name === 'PermissionExportAnalysis' ? 'Permission export' : 'Field usage'} analysis failed`, {
              body: newJob.statusMessage,
              tag: name,
            });
          } else if (data.lastActivityUpdate) {
            const progressUpdate = (data.results as { progress?: AsyncJob['progress'] } | undefined)?.progress;
            newJob = {
              ...newJob,
              lastActivity: new Date(),
              ...(progressUpdate ? { progress: progressUpdate } : {}),
            };
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
          } else {
            const { summary } = (data.results || {}) as { jobHistoryKey?: string; summary?: string };
            newJob = {
              ...newJob,
              results: data.results,
              finished: new Date(),
              lastActivity: new Date(),
              status: 'success',
              statusMessage: summary || 'Analysis complete',
              progress: undefined,
            };
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
            notifyUser(`${name === 'PermissionExportAnalysis' ? 'Permission export' : 'Field usage'} analysis finished`, {
              body: newJob.statusMessage,
              tag: name,
            });
          }
        } catch (ex) {
          logger.error('[ERROR][JOB] Error processing analysis job results', ex);
        }
        break;
      }
      case 'DesktopFileDownload': {
        try {
          let newJob = { ...data.job };
          if (error) {
            newJob = {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
              status: 'failed',
              statusMessage: error,
            };
            notifyUser(`File download failed`, { body: newJob.statusMessage, tag: 'DesktopFileDownload' });
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
          } else {
            const { success, error, filePath } = data.results as DownloadFileResult;
            const { recordIds = [] } = newJob.meta as { recordIds: string[] };

            newJob = {
              ...newJob,
              finished: new Date(),
              lastActivity: new Date(),
              status: 'success',
              statusMessage: `Successfully downloaded ${formatNumber(recordIds.length)} ${pluralizeIfMultiple('attachment', recordIds)}`,
              progress: undefined,
              results: filePath,
            };
            if (success) {
              notifyUser(`File download finished`, { tag: 'DesktopFileDownload' });
            } else {
              newJob = {
                ...newJob,
                status: 'failed',
                statusMessage: error || 'Failed to download files',
              };
              notifyUser(`File download failed`, { body: newJob.statusMessage, tag: 'DesktopFileDownload' });
            }
            setJobs((prevJobs) => ({ ...prevJobs, [newJob.id]: newJob }));
          }
        } catch (ex) {
          // TODO:
          logger.error('[ERROR][JOB] Error processing job results', ex);
        }
        break;
      }
      default:
        break;
    }
    if (data && data.lastActivityUpdate) {
      fromJetstreamEvents.emit({ type: 'lastActivityUpdate', payload: data.job });
    }
    if (data && !data.lastActivityUpdate && data.job) {
      fromJetstreamEvents.emit({ type: 'jobFinished', payload: data.job });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (jobsWorker) {
      jobsWorker.onmessage = (event: { data: WorkerMessage<AsyncJobType, AsyncJobWorkerMessageResponse> }) => {
        handleEvent(event.data as WorkerMessage<AsyncJobType, AsyncJobWorkerMessageResponse>);
      };
    }
  }, [handleEvent, setJobs]);

  function handleGoogleUploadFailure(
    {
      fileData,
      fileName,
      fileType,
      warning = '',
    }: {
      fileData: any;
      fileName: string;
      fileType: FileExtAllTypes;
      /** Appended to the failure message so a warning about the file itself is not lost behind the upload failure */
      warning?: string;
    },
    newJob: AsyncJob<unknown, unknown>,
    statusMessage = 'Records downloaded and saved to computer, saving to Google failed.',
    tag = 'UploadToGoogle',
  ) {
    fileName = `${fileName}.${fileType}`;
    // Failed to upload to google, save locally
    newJob.statusMessage = `${statusMessage}${warning}`;
    newJob.status = 'finished-warning';
    saveFile(fileData, fileName, (fileExtToMimeType as any)[fileType]);
    notifyUser(newJob.statusMessage, { tag });
  }

  function handleDismiss(job: AsyncJob) {
    const newJobs = jobs.filter(({ id }) => id !== job.id);
    setJobsArr(newJobs);
    if (newJobs.length === 0) {
      popoverRef.current?.close();
    }
  }

  function cancelJob(job: AsyncJob) {
    if (jobsWorker) {
      jobsWorker.postMessage({
        name: 'CancelJob',
        data: {
          job: { ...job, meta: null, results: null },
          org: job.org,
          apiVersion: defaultApiVersion,
        },
      });
      setJobs((prevJobs) => ({
        ...prevJobs,
        [job.id]: {
          ...job,
          cancelling: true,
        },
      }));
    }
  }

  return (
    <Popover
      ref={popoverRef}
      onChange={(open) => (isOpen.current = open)}
      header={
        <header className="slds-popover__header">
          <h2 className="slds-text-heading_small" id="background-jobs" title="Background Jobs">
            Background Jobs
          </h2>
        </header>
      }
      content={
        <div
          className="slds-popover__body slds-p-around_none"
          css={css`
            overflow-y: auto;
            max-height: 80vh;
          `}
        >
          <ul>
            {jobs.map((job) => (
              <Job key={job.id} job={job} cancelJob={cancelJob} dismiss={handleDismiss} />
            ))}
            {!jobs.length && <JobPlaceholder />}
          </ul>
        </div>
      }
      buttonProps={{
        className: classNames(
          'slds-dropdown-trigger slds-dropdown-trigger_click slds-button slds-button_icon slds-button_icon-container slds-button_icon-small slds-global-actions__notifications slds-global-actions__item-action',
          { 'slds-incoming-notification': activeJobCount || jobsUnread },
        ),
        title: `${activeJobCount} active job(s)`,
        'aria-live': 'assertive',
        'aria-atomic': true,
      }}
      // Show number of in progress jobs or just an indication that there are finished jobs that have not been viewed
      triggerAfterContent={
        (activeJobCount || jobsUnread) && (
          <span aria-hidden="true" className="slds-notification-badge slds-incoming-notification slds-show-notification">
            {activeJobCount ? activeJobCount : ' '}
          </span>
        )
      }
    >
      <Icon type="utility" icon="notification" className="slds-button__icon slds-global-header__icon" omitContainer />
      <span className="slds-assistive-text">{`${activeJobCount} active job(s)`}</span>
    </Popover>
  );
};

export default Jobs;
