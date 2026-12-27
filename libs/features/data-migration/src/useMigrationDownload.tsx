import { getErrorMessage } from '@jetstream/shared/utils';
import type { FileExtAllTypes, SalesforceOrgUi } from '@jetstream/types';
import { FileDownloadModal, fireToast } from '@jetstream/ui';
import { useState } from 'react';
import type { MigrationDownload } from './migration-downloads';

const ROW_DOWNLOAD_TYPES: FileExtAllTypes[] = ['xlsx', 'csv', 'json'];
const ZIP_DOWNLOAD_TYPES: FileExtAllTypes[] = ['zip'];

/** Prepares a file and opens the download dialog for it. Render `downloadModal` anywhere on the page. */
export function useMigrationDownload(org: SalesforceOrgUi | null) {
  const [download, setDownload] = useState<MigrationDownload | null>(null);
  const [preparing, setPreparing] = useState(false);

  async function openDownload(prepare: () => MigrationDownload | Promise<MigrationDownload>) {
    setPreparing(true);
    try {
      setDownload(await prepare());
    } catch (ex) {
      fireToast({ type: 'error', message: getErrorMessage(ex) });
    } finally {
      setPreparing(false);
    }
  }

  const downloadModal = download && org && (
    <FileDownloadModal
      org={org}
      googleIntegrationEnabled={false}
      googleShowUpgradeToPro={false}
      modalHeader={download.title}
      data={download.kind === 'rows' ? download.rows : download.blob}
      header={download.kind === 'rows' ? download.header : undefined}
      allowedTypes={download.kind === 'rows' ? ROW_DOWNLOAD_TYPES : ZIP_DOWNLOAD_TYPES}
      fileNameParts={download.fileNameParts}
      escapeCsvFormulas
      onModalClose={() => setDownload(null)}
    />
  );
  return { openDownload, preparing, downloadModal };
}
