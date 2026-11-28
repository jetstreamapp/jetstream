import { css, Global } from '@emotion/react';
import { Checkbox, SearchInput } from '@jetstream/ui';
import { MonacoEditor } from '@jetstream/ui-core';
import escapeRegExp from 'lodash/escapeRegExp';
import type { editor } from 'monaco-editor';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

const USER_DEBUG_REGEX = /\|USER_DEBUG\|/;
const HIGHLIGHT_CLASS = 'jetstream-apex-log-line-highlight';
const HIGHLIGHT_DURATION_MS = 4000;

export interface JumpToLineRequest {
  lineNumber: number;
  /** Increments for every request so jumping to the same line twice still triggers */
  requestId: number;
}

export interface ApexLogRawViewProps {
  logText: string;
  height: string;
  label?: string;
  jumpRequest?: JumpToLineRequest | null;
  /** Called once a jump request has been taken over, so a remount does not replay it */
  onJumpHandled?: () => void;
}

export function ApexLogRawView({ logText, height, label = 'Debug log', jumpRequest, onJumpHandled }: ApexLogRawViewProps) {
  const id = useId();
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const decorationsRef = useRef<editor.IEditorDecorationsCollection | null>(null);
  const highlightTimeoutRef = useRef<number | null>(null);
  const [isEditorMounted, setIsEditorMounted] = useState(false);
  const [textFilter, setTextFilter] = useState('');
  const [userDebug, setUserDebug] = useState(false);
  const [pendingLine, setPendingLine] = useState<number | null>(null);

  // A different log starts unfiltered
  useEffect(() => {
    setTextFilter('');
    setUserDebug(false);
  }, [logText]);

  // Line numbers refer to the full log, so a jump clears any filters first
  useEffect(() => {
    if (jumpRequest) {
      setTextFilter('');
      setUserDebug(false);
      setPendingLine(jumpRequest.lineNumber);
      onJumpHandled?.();
    }
    // Only a new request should trigger a jump, not a new callback identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpRequest]);

  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current) {
        window.clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, []);

  const visibleResults = useMemo(() => {
    if (!logText || (!userDebug && !textFilter)) {
      return logText;
    }
    let lines = logText.split('\n');
    if (userDebug) {
      lines = lines.filter((line) => USER_DEBUG_REGEX.test(line));
    }
    if (textFilter) {
      const textFilterRegex = new RegExp(escapeRegExp(textFilter), 'i');
      lines = lines.filter((line) => textFilterRegex.test(line));
    }
    return lines.join('\n');
  }, [logText, userDebug, textFilter]);

  const revealLine = useCallback((lineNumber: number) => {
    const editorInstance = editorRef.current;
    const model = editorInstance?.getModel();
    if (!editorInstance || !model || model.getLineCount() < lineNumber) {
      return false;
    }
    editorInstance.revealLineInCenter(lineNumber);
    editorInstance.setPosition({ lineNumber, column: 1 });
    decorationsRef.current?.clear();
    decorationsRef.current = editorInstance.createDecorationsCollection([
      {
        range: { startLineNumber: lineNumber, startColumn: 1, endLineNumber: lineNumber, endColumn: 1 },
        options: { isWholeLine: true, className: HIGHLIGHT_CLASS },
      },
    ]);
    if (highlightTimeoutRef.current) {
      window.clearTimeout(highlightTimeoutRef.current);
    }
    highlightTimeoutRef.current = window.setTimeout(() => decorationsRef.current?.clear(), HIGHLIGHT_DURATION_MS);
    return true;
  }, []);

  useEffect(() => {
    if (!pendingLine || !isEditorMounted || textFilter || userDebug) {
      return;
    }
    // Let the editor apply the new (unfiltered) value before revealing
    const frame = window.requestAnimationFrame(() => {
      if (revealLine(pendingLine)) {
        setPendingLine(null);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pendingLine, isEditorMounted, textFilter, userDebug, visibleResults, revealLine]);

  function handleMount(editorInstance: editor.IStandaloneCodeEditor) {
    editorRef.current = editorInstance;
    setIsEditorMounted(true);
  }

  return (
    <div className="slds-grid slds-grid_vertical">
      <Global
        styles={css`
          .${HIGHLIGHT_CLASS} {
            background-color: rgba(255, 183, 0, 0.35);
          }
        `}
      />
      <div className="slds-grid slds-grid_vertical-align-center slds-m-bottom_x-small">
        <div className="slds-grow slds-m-right_small">
          <SearchInput
            id={`${id}-log-filter`}
            value={textFilter}
            placeholder="Filter log lines"
            disabled={!logText}
            onChange={setTextFilter}
          />
        </div>
        <Checkbox id={`${id}-user-debug`} label="Limit to User Debug" checked={userDebug} disabled={!logText} onChange={setUserDebug} />
      </div>
      <MonacoEditor
        height={height}
        label={label}
        defaultLanguage="apex-log"
        // Sticky scroll would cover the line a jump reveals near the top of the log
        options={{ readOnly: true, contextmenu: false, stickyScroll: { enabled: false } }}
        value={visibleResults}
        onMount={handleMount}
      />
    </div>
  );
}

export default ApexLogRawView;
