// The upload docs call the pending state UPLOAD_IN_PROGRESS while the enum reference calls it IN_PROGRESS
// https://developer.chrome.com/docs/webstore/api/reference/rest/v2/UploadState
const IN_PROGRESS_STATES = ['IN_PROGRESS', 'UPLOAD_IN_PROGRESS'];

/**
 * The store can answer an upload with 200 before the package is processed, or when processing failed.
 * Resolves only once the package was accepted, so publish never submits an older draft.
 *
 * @param {{ uploadState?: string, crxVersion?: string }} uploadResponse
 * @param {object} options
 * @param {string | null} [options.expectedVersion] version the uploaded package must have, when known
 * @param {() => Promise<string | null | undefined>} options.fetchUploadState
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.maxPolls]
 */
export async function waitForUpload(
  { uploadState: initialState, crxVersion },
  { expectedVersion, fetchUploadState, pollIntervalMs = 10_000, maxPolls = 30 },
) {
  let uploadState = initialState;
  for (let poll = 0; poll < maxPolls && IN_PROGRESS_STATES.includes(uploadState); poll++) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    uploadState = await fetchUploadState();
  }

  if (IN_PROGRESS_STATES.includes(uploadState)) {
    throw new Error('The Chrome Web Store is still processing the upload. Nothing was published; re-run this publish later.');
  }
  if (uploadState !== 'SUCCEEDED') {
    throw new Error(`The Chrome Web Store did not accept the upload (state: ${uploadState ?? 'missing'}). Nothing was published.`);
  }
  if (expectedVersion && crxVersion && crxVersion !== expectedVersion) {
    throw new Error(`The Chrome Web Store received version ${crxVersion}, expected ${expectedVersion}. Nothing was published.`);
  }
}
