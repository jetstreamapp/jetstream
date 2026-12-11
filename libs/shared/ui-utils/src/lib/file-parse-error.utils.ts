import { getErrorMessage } from '@jetstream/shared/utils';
import { isSheetTooLargeError, isXlsxError } from './shared-ui-utils';

const PASSWORD_PROTECTED_MESSAGE = `Your file is password protected, remove the password and try again.`;

const BYTES_PER_GB = 1024 * 1024 * 1024;

/** The engine's own wording names the zip part and raw byte counts, which tells the user nothing they can act on */
function getSheetTooLargeMessage(declaredSize: unknown): string {
  const sizeText = typeof declaredSize === 'number' ? ` (about ${(declaredSize / BYTES_PER_GB).toFixed(1)} GB once uncompressed)` : '';
  return `This spreadsheet is too large to load${sizeText}. Split the data into smaller files and load them one at a time.`;
}

/**
 * User-facing message for a file that could not be read.
 *
 * The spreadsheet engine classifies what the file actually is (encrypted, a legacy .xls, .xlsb, .ods, or not a
 * spreadsheet at all) and its messages already name the fix, so they are shown as written. Everything else is a
 * genuinely unexpected failure and gets the generic prefix. A sheet over the engine's size cap is the exception: its
 * message is written in terms of zip parts and byte counts, so it is replaced with one that names the fix.
 *
 * The `password-protected` substring is a tested contract of the engine, kept here as a fallback for an error
 * that lost its prototype crossing a realm boundary.
 */
export function getFileParseErrorMessage(error: unknown): string {
  const message = getErrorMessage(error);
  if (isSheetTooLargeError(error)) {
    return getSheetTooLargeMessage(error.detail?.declaredSize);
  }
  if (isXlsxError(error)) {
    return error.code === 'ENCRYPTED' ? PASSWORD_PROTECTED_MESSAGE : message;
  }
  if (message.includes('password-protected')) {
    return PASSWORD_PROTECTED_MESSAGE;
  }
  return `There was an error reading your file. ${message}`;
}
