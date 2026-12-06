/**
 * Builds an `attachment` Content-Disposition value from a user-influenced file name.
 *
 * Quotes, backslashes and control characters are removed so the name cannot break out of the quoted value and append
 * header parameters. Node refuses header values outside Latin-1, so the quoted name is ASCII-only and the real name is
 * also sent RFC 6266 encoded (`filename*`).
 */
export function buildAttachmentContentDisposition(fileName: string | null | undefined, fallbackFileName: string): string {
  // eslint-disable-next-line no-control-regex
  const safeFileName = (fileName || '').replace(/["\\\u0000-\u001f\u007f]/g, '') || fallbackFileName;
  const asciiFileName = safeFileName.replace(/[^\x20-\x7e]/g, '_');
  const encodedFileName = encodeURIComponent(safeFileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFileName}"; filename*=UTF-8''${encodedFileName}`;
}
