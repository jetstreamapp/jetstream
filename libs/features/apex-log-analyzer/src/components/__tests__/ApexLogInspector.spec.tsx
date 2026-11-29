/* eslint-disable import/first -- vi.mock calls must be evaluated before the modules they intercept are imported */
import { describe, expect, it, vi } from 'vitest';

// The `@jetstream/ui` barrel pulls in a drag-and-drop dependency that reads `ResizeObserver` at module evaluation
vi.hoisted(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    } as unknown as typeof ResizeObserver;
  }
});

vi.mock('@jetstream/ui-core', () => ({
  MonacoEditor: ({ value }: { value: string }) => <pre data-testid="raw-log">{value}</pre>,
}));

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { apexLogParserClient } from '../../worker/apex-log-parser-client';
import { ApexLogInspector } from '../ApexLogInspector';
import { ApexLogRawView } from '../ApexLogRawView';

function readFixture(name: string) {
  return readFileSync(join(import.meta.dirname, '../../worker/__tests__/fixtures', name), 'utf8');
}

function clickRadio(name: string) {
  // SLDS hides the native radio input, the label is what users click
  fireEvent.click(screen.getByText(name).closest('label') as HTMLLabelElement);
}

describe('ApexLogInspector', () => {
  it('renders the empty state when there is no log', () => {
    render(<ApexLogInspector logText={null} height="400px" emptyState={<p>Nothing here</p>} />);
    expect(screen.getByText('Nothing here')).toBeTruthy();
  });

  it('starts in raw mode and does not parse until analysis is requested', () => {
    const analyzeSpy = vi.spyOn(apexLogParserClient, 'analyze');
    const logText = readFixture('standard-apex-dml.log.txt');
    render(<ApexLogInspector logText={logText} height="400px" />);
    expect(screen.getByTestId('raw-log').textContent).toBe(logText);
    expect(analyzeSpy).not.toHaveBeenCalled();
    analyzeSpy.mockRestore();
  });

  it('analyzes on demand and jumps back to the raw log line', async () => {
    const logText = readFixture('fatal-exception.log.txt');
    render(<ApexLogInspector logText={logText} height="400px" />);

    await act(async () => {
      clickRadio('Analyze');
    });

    await waitFor(() => expect(screen.getByRole('tab', { name: 'Overview' })).toBeTruthy());
    expect(screen.getByRole('group', { name: 'Log summary' }).textContent).toContain('System.NullPointerException');
    expect(screen.getByText('Exceptions & Log Warnings')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'View in Raw Log' })[0]);
    });
    expect(screen.getByTestId('raw-log')).toBeTruthy();
  });

  it('explains when the text is not a debug log', async () => {
    render(<ApexLogInspector logText="just some notes" height="400px" />);
    await act(async () => {
      clickRadio('Analyze');
    });
    await waitFor(() => expect(screen.getByText(/does not look like a Salesforce debug log/)).toBeTruthy());
  });
});

describe('ApexLogRawView', () => {
  it('reports a jump request as handled once, so a remount cannot replay it', () => {
    const onJumpHandled = vi.fn();
    const jumpRequest = { lineNumber: 2, requestId: 1 };
    const { rerender } = render(
      <ApexLogRawView logText={'a\nb\nc'} height="400px" jumpRequest={jumpRequest} onJumpHandled={onJumpHandled} />,
    );
    expect(onJumpHandled).toHaveBeenCalledTimes(1);

    rerender(<ApexLogRawView logText={'a\nb\nc'} height="400px" jumpRequest={jumpRequest} onJumpHandled={vi.fn()} />);
    expect(onJumpHandled).toHaveBeenCalledTimes(1);

    rerender(
      <ApexLogRawView logText={'a\nb\nc'} height="400px" jumpRequest={{ lineNumber: 2, requestId: 2 }} onJumpHandled={onJumpHandled} />,
    );
    expect(onJumpHandled).toHaveBeenCalledTimes(2);
  });
});
