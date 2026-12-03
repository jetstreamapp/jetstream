/** Folder names are trimmed; an empty name means "no folder" */
export function normalizeFolder(folder: string | null | undefined): string | null {
  return folder?.trim() || null;
}
