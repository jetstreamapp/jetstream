/// <reference types="@maxim_mazurok/gapi.client.drive-v3" />
/// <reference types="google.picker" />
import { logger } from '@jetstream/shared/client-logger';
import { binaryStringToBytes, GoogleApiClientConfig, useDrivePicker } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { InputReadGoogleSheet, Maybe } from '@jetstream/types';
import classNames from 'classnames';
import uniqueId from 'lodash/uniqueId';
import { FunctionComponent, useCallback, useEffect, useRef, useState } from 'react';
import HelpText from '../../widgets/HelpText';
import Icon from '../../widgets/Icon';
import Spinner from '../../widgets/Spinner';
import Tooltip from '../../widgets/Tooltip';
import { ariaDisabledButtonProps } from '../button/aria-disabled-button.utils';
import { SCRIPT_LOAD_ERR_MESSAGE } from './file-selector-utils';
import { useFilename } from './useFilename';

export interface GoogleFileSelectorProps {
  apiConfig: GoogleApiClientConfig;
  id?: string;
  className?: string;
  filename?: Maybe<string>;
  inputGoogleFile?: Maybe<google.picker.DocumentObject>;
  label?: string;
  buttonLabel?: string;
  helpText?: string;
  labelHelp?: string | null;
  hideLabel?: boolean;
  isRequired?: boolean;
  disabled?: boolean;
  onSelectorVisible?: (isVisible: boolean) => void;
  onSelected?: (data: google.picker.ResponseObject) => void;
  onReadFile: (fileContent: InputReadGoogleSheet) => void | Promise<void>;
  onError?: (error: string) => void;
}

export const GoogleFileSelector: FunctionComponent<GoogleFileSelectorProps> = ({
  apiConfig,
  id = uniqueId('google-file-input'),
  className,
  filename,
  inputGoogleFile,
  label,
  buttonLabel = 'Choose Google Sheet',
  hideLabel,
  labelHelp,
  helpText,
  isRequired,
  disabled,
  onSelectorVisible,
  onSelected,
  onReadFile,
  onError,
}) => {
  const [labelId] = useState(() => `${id}-label`);
  const { data, error: scriptLoadError, loading: googleApiLoading, isVisible, openPicker } = useDrivePicker(apiConfig);
  const [loading, setLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<Maybe<google.picker.DocumentObject>>(inputGoogleFile);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [{ managedFilename, filenameTruncated }, setManagedFilename] = useFilename(filename);
  // The download handlers are stable, so they read the latest callbacks from here
  const callbackRefs = useRef({ onReadFile, onError });
  callbackRefs.current = { onReadFile, onError };

  useEffect(() => {
    if (errorMessage && onError) {
      onError(errorMessage);
    }
  }, [errorMessage, onError]);

  useEffect(() => {
    onSelectorVisible && onSelectorVisible(isVisible);
  }, [onSelectorVisible, isVisible]);

  useEffect(() => {
    if (scriptLoadError) {
      setErrorMessage(SCRIPT_LOAD_ERR_MESSAGE);
    } else if (errorMessage === SCRIPT_LOAD_ERR_MESSAGE) {
      setErrorMessage(null);
    }
  }, [scriptLoadError, errorMessage]);

  const handleDownloadFile = useCallback(
    async (selectedItem: google.picker.DocumentObject) => {
      try {
        setLoading(true);
        if (!selectedItem.name) {
          throw new Error('The selected file has no name.');
        }
        let resultBody: string;
        if (selectedItem.type === google.picker.Type.DOCUMENT) {
          const results = await gapi.client.drive.files.export({
            fileId: selectedItem.id,
            // https://developers.google.com/drive/api/v3/ref-export-formats
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          });
          resultBody = results.body;
        } else {
          // Anything that is not a native Google doc comes back byte-for-byte as it is stored in Drive,
          // so a .csv stays a .csv and is parsed as one by whoever receives it
          const results = await gapi.client.drive.files.get({
            fileId: selectedItem.id,
            alt: 'media',
          });
          resultBody = results.body;
        }
        // The file is handed on unparsed - whoever receives it decides how to read it and reports its own errors.
        // Waiting on the receiver keeps the selector busy until the file is actually usable.
        // The gapi client hands back the response body as a binary string (one byte per char code) rather than
        // bytes, so it is converted once here and every consumer downstream works with the file's actual bytes.
        try {
          await callbackRefs.current.onReadFile({
            name: selectedItem.name,
            bytes: binaryStringToBytes(resultBody).buffer as ArrayBuffer,
            selectedFile: selectedItem,
          });
        } catch (ex) {
          // The receiver has already told the user why the file is unusable, so the only thing left to do is to
          // not present it as the selected file - whatever was loaded before stays loaded
          logger.warn('Selected file was rejected by the receiver', ex);
          return;
        }
        setSelectedFile(selectedItem);
        setManagedFilename(selectedItem.name);
      } catch (ex) {
        logger.error('Error exporting file', ex);
        const errorMessage = (ex as { result?: { error?: { message?: string } } })?.result?.error?.message || getErrorMessage(ex) || '';
        callbackRefs.current.onError?.(`Error loading selected file. ${errorMessage}`);
        setErrorMessage(`Error loading selected file. ${errorMessage}`);
        setManagedFilename(null);
        setSelectedFile(undefined);
      } finally {
        setLoading(false);
      }
    },
    [setManagedFilename],
  );

  const handleFileSelected = useCallback(
    (data: google.picker.ResponseObject) => {
      try {
        if (Array.isArray(data.docs) && data.docs.length > 0) {
          const selectedItem = data.docs[0];
          handleDownloadFile(selectedItem);
        }
      } catch (ex) {
        logger.error('Error exporting file', ex);
        const errorMessage = (ex as { result?: { error?: { message?: string } } })?.result?.error?.message || getErrorMessage(ex) || '';
        callbackRefs.current.onError?.(`Error loading selected file. ${errorMessage}`);
        setErrorMessage(`Error loading selected file. ${errorMessage}`);
        setManagedFilename(null);
        setSelectedFile(undefined);
      }
    },
    [handleDownloadFile, setManagedFilename],
  );

  useEffect(() => {
    if (data) {
      onSelected && onSelected(data);
      handleFileSelected(data);
    }
  }, [data, handleFileSelected, onSelected]);

  const handleOpenPicker = useCallback(() => {
    openPicker({
      views: [
        { view: new google.picker.DocsView(window.google.picker.ViewId.SPREADSHEETS).setIncludeFolders(true) },
        { view: new google.picker.DocsView(window.google.picker.ViewId.SPREADSHEETS), label: 'All spreadsheets' },
        { view: new google.picker.DocsView(window.google.picker.ViewId.SPREADSHEETS).setStarred(true), label: 'Starred spreadsheets' },
        { view: new google.picker.DocsView(window.google.picker.ViewId.SPREADSHEETS).setEnableDrives(true).setIncludeFolders(true) },
      ],
      features: [window.google.picker.Feature.SUPPORT_DRIVES],
    });
  }, [openPicker]);

  return (
    <div className={classNames('slds-form-element', { 'slds-has-error': !!errorMessage }, className)}>
      <span className={classNames('slds-form-element__label', { 'slds-assistive-text': hideLabel || !label })} id={labelId}>
        {isRequired && (
          <abbr className="slds-required" title="required">
            *{' '}
          </abbr>
        )}
        {label}
      </span>
      {labelHelp && label && !hideLabel && <HelpText id={`${id}-label-help-text`} content={labelHelp} />}
      <div className="slds-form-element__control">
        <label className="slds-file-selector__body" htmlFor={id}>
          <button
            type="button"
            className="slds-is-relative slds-button slds-button_neutral"
            onClick={handleOpenPicker}
            disabled={googleApiLoading || disabled}
            aria-labelledby={`${labelId}`}
          >
            <Icon type="doctype" icon="gdrive" className="slds-button__icon slds-button__icon_left" omitContainer />
            {buttonLabel}
            {(loading || googleApiLoading) && !errorMessage && <Spinner size="small" />}
          </button>
        </label>
        {selectedFile && (
          <Tooltip content={'Refresh file from Google'}>
            <button
              type="button"
              className="slds-button slds-button_icon slds-button_icon-container"
              aria-label="Refresh file from Google"
              {...ariaDisabledButtonProps(loading, () => handleDownloadFile(selectedFile))}
            >
              <Icon type="utility" icon="refresh" className="slds-button__icon" omitContainer />
            </button>
          </Tooltip>
        )}
      </div>
      {helpText && !selectedFile?.name && (
        <div className="slds-form-element__help slds-truncate" id="file-input-help" title={helpText}>
          {helpText}
        </div>
      )}
      {managedFilename && (
        <div className="slds-form-element__help slds-truncate" id="file-input-help" title={managedFilename}>
          {filenameTruncated}
        </div>
      )}
      {errorMessage && (
        <div className="slds-form-element__help slds-truncate" id="file-input-error">
          {errorMessage}
        </div>
      )}
    </div>
  );
};

export default GoogleFileSelector;
