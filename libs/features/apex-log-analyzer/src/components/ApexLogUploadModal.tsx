import { css } from '@emotion/react';
import { INPUT_ACCEPT_FILETYPES } from '@jetstream/shared/constants';
import { decodeTextFile } from '@jetstream/shared/ui-utils';
import { InputReadFileContent } from '@jetstream/types';
import { FileSelector, Input, Modal, Tabs, Textarea } from '@jetstream/ui';
import { useId, useRef, useState } from 'react';

export const MAX_LOCAL_LOG_SIZE_MB = 50;
export const LOCAL_LOG_ACCEPT = [INPUT_ACCEPT_FILETYPES.LOG, INPUT_ACCEPT_FILETYPES.TEXT];

export interface LocalApexLogInput {
  name: string;
  logText: string;
  source: 'file' | 'paste';
}

export type ApexLogUploadModalTab = 'file' | 'paste';

export interface ApexLogUploadModalProps {
  initialTab?: ApexLogUploadModalTab;
  onClose: () => void;
  onOpenLog: (log: LocalApexLogInput) => void;
}

export function ApexLogUploadModal({ initialTab = 'file', onClose, onOpenLog }: ApexLogUploadModalProps) {
  const id = useId();
  const pasteRef = useRef<HTMLTextAreaElement>(null);
  const [activeTab, setActiveTab] = useState<ApexLogUploadModalTab>(initialTab);
  const [file, setFile] = useState<{ name: string; logText: string } | null>(null);
  const [pastedText, setPastedText] = useState('');
  const [pastedLabel, setPastedLabel] = useState('');

  const canSubmit = activeTab === 'file' ? !!file : !!pastedText.trim();

  function handleReadFile({ filename, content }: InputReadFileContent) {
    setFile({ name: filename, logText: typeof content === 'string' ? content : decodeTextFile(content) });
  }

  function handleSubmit() {
    if (activeTab === 'file' && file) {
      onOpenLog({ name: file.name, logText: file.logText, source: 'file' });
    } else if (activeTab === 'paste' && pastedText.trim()) {
      onOpenLog({ name: pastedLabel.trim() || 'Pasted log', logText: pastedText, source: 'paste' });
    }
  }

  return (
    <Modal
      header="Open Debug Log"
      tagline="Analyzed locally in your browser, log contents never leave your device."
      size="lg"
      closeOnBackdropClick={false}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="slds-button slds-button_neutral" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="slds-button slds-button_brand" disabled={!canSubmit} onClick={handleSubmit}>
            Open Log
          </button>
        </>
      }
    >
      <div
        css={css`
          min-height: 20rem;
        `}
      >
        <Tabs
          initialActiveId={activeTab}
          onChange={(tabId) => setActiveTab(tabId as ApexLogUploadModalTab)}
          tabs={[
            {
              id: 'file',
              title: 'Upload File',
              content: (
                <FileSelector
                  id={`${id}-file`}
                  label="Debug log file"
                  buttonLabel="Choose .log / .txt File"
                  accept={LOCAL_LOG_ACCEPT}
                  maxAllowedSizeMB={MAX_LOCAL_LOG_SIZE_MB}
                  userHelpText="Any Salesforce debug log, for example one downloaded from Setup or the Developer Console."
                  onReadFile={handleReadFile}
                />
              ),
            },
            {
              id: 'paste',
              title: 'Paste Log',
              content: (
                <>
                  <Input id={`${id}-label`} label="Name (optional)" className="slds-m-bottom_small">
                    <input
                      id={`${id}-label`}
                      className="slds-input"
                      placeholder="Pasted log"
                      value={pastedLabel}
                      onChange={(event) => setPastedLabel(event.target.value)}
                    />
                  </Input>
                  <Textarea id={`${id}-paste`} label="Debug log contents">
                    <textarea
                      ref={pasteRef}
                      id={`${id}-paste`}
                      className="slds-textarea"
                      css={css`
                        min-height: 16rem;
                        font-family: var(--slds-g-font-family-monospace, monospace);
                        font-size: 0.75rem;
                      `}
                      placeholder="Paste the full text of a debug log"
                      value={pastedText}
                      onChange={(event) => setPastedText(event.target.value)}
                    />
                  </Textarea>
                </>
              ),
            },
          ]}
        />
      </div>
    </Modal>
  );
}

export default ApexLogUploadModal;
