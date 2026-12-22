import { basename } from 'node:path';
import { z } from 'zod';
import { fs } from 'zx';

// https://mozilla.github.io/addons-server/topics/api/addons.html#version-detail
const amoVersionSchema = z.object({
  is_disabled: z.boolean().nullish(),
  file: z.object({ status: z.string().nullish() }).nullish(),
  // Only returned to the add-on's own authors
  source: z.string().nullish(),
  is_source_editable: z.boolean().nullish(),
});

/**
 * Decides what is left to do for a version AMO already has.
 * web-ext creates the version first and attaches the source archive with a second request, so a version can
 * exist without the source AMO needs to review the minified build.
 *
 * @returns {'complete' | 'missing-source'}
 */
export function getExistingVersionState(responseBody, version) {
  const { is_disabled, file, source, is_source_editable } = amoVersionSchema.parse(responseBody);
  // A rejected or disabled version still exists, but it will never go live and its number can't be submitted again.
  if (is_disabled || file?.status === 'disabled') {
    throw new Error(
      `AMO has version ${version}, but it was rejected or disabled, so it will not be published. ` +
        'AMO never accepts the same version number twice: release a new version instead of re-running this publish.',
    );
  }
  if (source) {
    return 'complete';
  }
  if (is_source_editable === false) {
    throw new Error(
      `AMO has version ${version} without its source archive and no longer accepts one through the API. ` +
        'Attach web-extension-source.zip to the version in the AMO developer hub.',
    );
  }
  return 'missing-source';
}

export async function uploadVersionSource(versionUrl, sourceZipPath, authorizationHeader) {
  const formData = new FormData();
  formData.set('source', new File([fs.readFileSync(sourceZipPath)], basename(sourceZipPath)));
  const response = await fetch(versionUrl, {
    method: 'PATCH',
    headers: { Authorization: authorizationHeader },
    body: formData,
  });
  if (!response.ok) {
    throw new Error(`Failed to upload the source archive to AMO: ${response.status} ${await response.text()}`);
  }
}
