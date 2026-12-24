import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { useGlobalEventHandler } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { InputAcceptType, InputReadFileContent, Maybe } from '@jetstream/types';
import classNames from 'classnames';
import isString from 'lodash/isString';
import { FunctionComponent, useCallback, useRef, useState } from 'react';
import HelpText from '../../widgets/HelpText';
import Icon from '../../widgets/Icon';
import { readFileForUpload } from './file-selector-utils';
import { getPastedFile } from './getPastedFile';
import { useFilename } from './useFilename';

export interface FileSelectorProps {
  className?: string;
  id: string;
  label: string;
  buttonLabel?: string;
  labelHelp?: string | null;
  /** @deprecated I guess? is not used in code, use `userHelpText` instead */
  helpText?: React.ReactNode | string; // FIXME: does not appear to be used, userHelpText is used
  isRequired?: boolean;
  filename?: Maybe<string>; // optional, will be managed if not provided
  omitFilename?: boolean;
  hideLabel?: boolean;
  disabled?: boolean;
  accept?: InputAcceptType[];
  allowFromClipboard?: boolean;
  /**
   * Regex to filter clipboard items when pasting from clipboard
   * This is from the "type" and is structured like "image/png" or "text/plain"
   */
  allowFromClipboardAcceptType?: RegExp;
  userHelpText?: React.ReactNode | string;
  hasError?: boolean;
  errorMessage?: React.ReactNode | string;
  maxAllowedSizeMB?: number;
  allowMultipleFiles?: boolean;
  onReadFile: (fileContent: InputReadFileContent) => void;
}

export const FileSelector: FunctionComponent<FileSelectorProps> = ({
  className,
  id,
  label,
  buttonLabel = 'Upload File',
  labelHelp,
  filename,
  omitFilename = false,
  isRequired,
  hideLabel,
  disabled,
  accept,
  allowFromClipboard,
  allowFromClipboardAcceptType,
  userHelpText,
  hasError,
  errorMessage,
  maxAllowedSizeMB,
  allowMultipleFiles = false,
  onReadFile,
}) => {
  const [labelPrimaryId] = useState(() => `${id}-label-primary`);
  const [labelSecondaryId] = useState(() => `${id}-label`);
  const [systemErrorMessage, setSystemErrorMessage] = useState<string | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [{ managedFilename, filenameTruncated }, setManagedFilename] = useFilename(filename);
  // Files are read asynchronously, so the callback is looked up when the content is ready rather than when reading began
  const onReadFileRef = useRef(onReadFile);
  onReadFileRef.current = onReadFile;

  function preventEventDefaults(event: React.DragEvent<HTMLDivElement> | React.ChangeEvent<HTMLInputElement>) {
    event.preventDefault();
    event.stopPropagation();
  }

  function handleDragEnter(event: React.DragEvent<HTMLDivElement>) {
    preventEventDefaults(event);
    setIsDraggingOver(!disabled);
  }

  function handleDragLeave(event: React.DragEvent<HTMLDivElement>) {
    preventEventDefaults(event);
    setIsDraggingOver(false);
  }

  function handleDrop(event: React.DragEvent<HTMLDivElement>) {
    preventEventDefaults(event);
    setIsDraggingOver(false);
    if (disabled) {
      return;
    }
    handleFiles(event.dataTransfer?.files);
  }

  function handleInputChange(event: React.ChangeEvent<HTMLInputElement>) {
    preventEventDefaults(event);
    event.target?.files && handleFiles(event.target.files);
  }

  function handlePaste(event: ClipboardEvent) {
    try {
      if (disabled || !allowFromClipboard || !event.clipboardData || !event.clipboardData?.items?.length) {
        return;
      }
      const item = event.clipboardData.items[0];
      if (allowFromClipboardAcceptType && !allowFromClipboardAcceptType.test(item.type)) {
        return;
      }
      if (item.kind === 'file') {
        setSystemErrorMessage(null);
        setManagedFilename(null);
        handleFile(item.getAsFile());
      } else if (item.kind === 'string') {
        item.getAsString((content) => {
          const pastedFile = getPastedFile(content, accept);
          if (pastedFile) {
            setManagedFilename(pastedFile.filename);
            onReadFileRef.current({ ...pastedFile, isPasteFromClipboard: true });
          }
        });
      }
    } catch (ex) {
      logger.warn('[CLIPBOARD] Failed to handle clipboard paste', ex);
    }
  }

  // The window listener stays attached across renders, so it reads the latest handler (and with it the latest props)
  const handlePasteRef = useRef(handlePaste);
  handlePasteRef.current = handlePaste;
  useGlobalEventHandler(
    'paste',
    useCallback((event: ClipboardEvent) => handlePasteRef.current(event), []),
  );

  async function handleFiles(files: FileList) {
    try {
      setSystemErrorMessage(null);
      setManagedFilename(null);
      if (!files || files.length === 0) {
        return;
      } else if (!allowMultipleFiles && files.length > 1) {
        throw new Error('Only 1 file is supported');
      }
      for (const file of Array.from(files)) {
        await handleFile(file);
      }
    } catch (ex) {
      setSystemErrorMessage(getErrorMessage(ex));
      setManagedFilename(null);
    }
  }

  async function handleFile(file: File | null) {
    try {
      if (!file) {
        return;
      }
      logger.info(file);
      setManagedFilename(file.name);
      const fileContent = await readFileForUpload(file, { accept, maxAllowedSizeMB });
      onReadFileRef.current(fileContent);
    } catch (ex) {
      setSystemErrorMessage(getErrorMessage(ex));
      setManagedFilename(null);
    } finally {
      if (inputRef?.current) {
        inputRef.current.value = '';
      }
    }
  }

  function hasErrorState() {
    return systemErrorMessage || (hasError && errorMessage);
  }

  return (
    <div className={classNames('slds-form-element', { 'slds-has-error': hasErrorState() }, className)}>
      <span className={classNames('slds-form-element__label', { 'slds-assistive-text': hideLabel })} id={labelPrimaryId}>
        {isRequired && (
          <abbr className="slds-required" title="required">
            *{' '}
          </abbr>
        )}
        {label}
      </span>
      {labelHelp && label && !hideLabel && <HelpText id={`${id}-label-help-text`} content={labelHelp} />}
      <div className="slds-form-element__control">
        <div className="slds-file-selector slds-file-selector_files">
          <div
            className={classNames('slds-file-selector__dropzone', { 'slds-has-drag-over': isDraggingOver && !hasErrorState() })}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragEnter}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <input
              ref={inputRef}
              type="file"
              className="slds-file-selector__input slds-assistive-text"
              accept={accept ? accept.join(', ') : undefined}
              multiple={allowMultipleFiles}
              id={id}
              aria-invalid={hasErrorState() ? true : undefined}
              aria-describedby={`${labelHelp && label && !hideLabel ? `${id}-label-help-text ` : ''}${id}-file-input-help ${id}-file-input-system-error ${id}-file-input-error ${id}-file-input-name`}
              aria-labelledby={`${labelPrimaryId} ${labelSecondaryId}`}
              disabled={disabled}
              onChange={handleInputChange}
            />
            <label className="slds-file-selector__body" htmlFor={id} id={labelSecondaryId}>
              <span className="slds-file-selector__button slds-button slds-button_neutral">
                <Icon type="utility" icon="upload" className="slds-button__icon slds-button__icon_left" omitContainer />
                {buttonLabel}
              </span>
              <span className="slds-file-selector__text slds-medium-show">Drop File</span>
            </label>
            {allowFromClipboard && <div className="slds-file-selector__text slds-m-top_xx-small">Or paste from clipboard</div>}
          </div>
        </div>
      </div>
      <div
        css={css`
          min-height: 20px;
        `}
      >
        {!!userHelpText && (omitFilename || !managedFilename) && (
          <div
            className="slds-form-element__help slds-truncate"
            id={`${id}-file-input-help`}
            title={isString(userHelpText) ? userHelpText : ''}
          >
            {userHelpText}
          </div>
        )}
        {!omitFilename && filenameTruncated && (
          <div className="slds-form-element__help slds-truncate" id={`${id}-file-input-name`} title={managedFilename || ''}>
            {filenameTruncated}
          </div>
        )}
        {systemErrorMessage && (
          <div className="slds-form-element__help slds-truncate" id={`${id}-file-input-system-error`}>
            {systemErrorMessage}
          </div>
        )}
        {hasError && errorMessage && (
          <div className="slds-form-element__help slds-truncate" id={`${id}-file-input-error`}>
            {errorMessage}
          </div>
        )}
      </div>
    </div>
  );
};

export default FileSelector;
