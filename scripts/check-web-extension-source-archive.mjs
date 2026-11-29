/**
 * Fails when a tracked file is one the web extension's source archive refuses to publish (keys, logs,
 * env files). The release builds that archive, so without this check a forbidden file is only noticed
 * when a release fails part way through.
 */

import { listSourceArchiveFiles } from './lib/web-extension-source-archive.mjs';

try {
  const sourceFiles = await listSourceArchiveFiles(process.cwd());
  console.log(`Web extension source archive is publishable (${sourceFiles.length} files).`);
} catch (error) {
  console.error(error.message);
  console.error('\nRename or remove these files, a test fixture can use a different extension such as `.log.txt`.');
  process.exit(1);
}
