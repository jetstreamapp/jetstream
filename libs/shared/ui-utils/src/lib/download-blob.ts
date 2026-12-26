/** Matches file-saver: long enough for slow browsers and save dialogs to start reading the largest files */
const REVOKE_OBJECT_URL_DELAY_MS = 40_000;

/** Prompts the browser to save a blob as a file */
export function downloadBlob(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename || 'download';
  anchor.rel = 'noopener';

  setTimeout(() => URL.revokeObjectURL(objectUrl), REVOKE_OBJECT_URL_DELAY_MS);
  // The anchor is never attached to the page, so the click cannot reach document-level click handlers
  setTimeout(() => anchor.dispatchEvent(new MouseEvent('click')), 0);
}
