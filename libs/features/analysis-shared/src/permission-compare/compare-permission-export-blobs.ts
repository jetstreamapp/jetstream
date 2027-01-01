import { gzipDecode } from '@jetstream/shared/utils';
import type { PermissionExportFullResult } from '@jetstream/types';
import { comparePermissionExports, type PermissionExportComparison } from './compare-permission-exports';

export async function comparePermissionExportBlobs(baselineBlob: Uint8Array, currentBlob: Uint8Array): Promise<PermissionExportComparison> {
  const [baseline, current] = await Promise.all([
    gzipDecode<PermissionExportFullResult>(baselineBlob),
    gzipDecode<PermissionExportFullResult>(currentBlob),
  ]);
  return comparePermissionExports(baseline, current);
}
