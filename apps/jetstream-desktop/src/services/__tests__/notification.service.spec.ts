import { dialog } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openExternalSafe } from '../../utils/url.utils';
import { showCriticalConfirmationDialog } from '../notification.service';

vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [{}] },
  dialog: { showMessageBoxSync: vi.fn() },
  Notification: vi.fn(),
}));
vi.mock('electron-log', () => ({ default: { debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../utils/url.utils', () => ({ openExternalSafe: vi.fn() }));
vi.mock('../api.service', () => ({ checkNotifications: vi.fn() }));
vi.mock('../persistence.service', () => ({}));

const ACTION_URL = 'https://getjetstream.app/action';

describe('showCriticalConfirmationDialog', () => {
  /** Answers with the button that has the given label, or with `cancelId` when the dialog is dismissed */
  function answerWith(label: string | null) {
    vi.mocked(dialog.showMessageBoxSync).mockImplementation((...args: unknown[]) => {
      const { buttons = [], cancelId = 0 } = args.at(-1) as Electron.MessageBoxSyncOptions;
      return label === null ? cancelId : buttons.indexOf(label);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens the link when the user continues', () => {
    answerWith('Continue');
    showCriticalConfirmationDialog('Title', 'Message', ACTION_URL);
    expect(openExternalSafe).toHaveBeenCalledExactlyOnceWith(ACTION_URL);
  });

  it.each(['Cancel', null])('does not open the link when the answer is %s', (label) => {
    answerWith(label);
    showCriticalConfirmationDialog('Title', 'Message', ACTION_URL);
    expect(openExternalSafe).not.toHaveBeenCalled();
  });

  it('only acknowledges a message without a link', () => {
    answerWith('OK');
    showCriticalConfirmationDialog('Title', 'Message');
    expect(openExternalSafe).not.toHaveBeenCalled();
  });
});
