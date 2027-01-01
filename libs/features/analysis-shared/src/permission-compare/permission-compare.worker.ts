/// <reference lib="webworker" />
import { comparePermissionExportBlobs } from './compare-permission-export-blobs';
import type { PermissionCompareRequest, PermissionCompareResponse } from './permission-compare-client';

declare const self: DedicatedWorkerGlobalScope;

self.onmessage = async (event: MessageEvent<PermissionCompareRequest>) => {
  let response: PermissionCompareResponse;
  try {
    const { baselineBlob, currentBlob } = event.data;
    response = { success: true, result: await comparePermissionExportBlobs(baselineBlob, currentBlob) };
  } catch (ex) {
    response = { success: false, error: ex instanceof Error ? ex.message : String(ex) };
  }
  self.postMessage(response);
};
