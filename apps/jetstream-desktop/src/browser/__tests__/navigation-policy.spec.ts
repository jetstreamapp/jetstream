import { HTTP } from '@jetstream/shared/constants';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyNavigationPolicy } from '../navigation-policy';

const mocks = vi.hoisted(() => ({
  openExternalSafe: vi.fn(),
  initApiConnection: vi.fn(),
  getFrontdoorLoginUrl: vi.fn(),
}));

vi.mock('electron-log/main', () => ({ default: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('../../config/environment', () => ({ ENV: { CLIENT_URL: 'app://jetstream/client/index.html' } }));
vi.mock('../../utils/url.utils', () => ({ openExternalSafe: mocks.openExternalSafe }));
vi.mock('../../utils/route.utils', () => ({ initApiConnection: mocks.initApiConnection }));
vi.mock('../config', () => ({ getWindowConfig: (_icon: unknown, config: object) => ({ ...config, privileged: true }) }));

type OpenHandler = (details: { url: string }) => { action: string; overrideBrowserWindowOptions?: object };

class FakeWebContents extends EventEmitter {
  openHandler!: OpenHandler;
  setWindowOpenHandler = (handler: OpenHandler) => {
    this.openHandler = handler;
  };

  /** Mirrors Electron: returns whether a listener cancelled the navigation */
  navigate(eventName: 'will-navigate' | 'will-redirect', url: string) {
    const event = { preventDefault: vi.fn() };
    this.emit(eventName, event, url);
    return event.preventDefault.mock.calls.length > 0;
  }
}

function createPolicyWindow() {
  const webContents = new FakeWebContents();
  applyNavigationPolicy(webContents as unknown as Electron.WebContents, {} as Electron.NativeImage);
  return webContents;
}

function createChild(parent: FakeWebContents) {
  const child = new FakeWebContents();
  parent.emit('did-create-window', { webContents: child });
  return child;
}

describe('applyNavigationPolicy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('main window', () => {
    it('lets the app navigate within its own origin', () => {
      const webContents = createPolicyWindow();

      expect(webContents.navigate('will-navigate', 'app://jetstream/client/index.html#/query')).toBe(false);
      expect(webContents.navigate('will-redirect', 'app://jetstream/client/index.html')).toBe(false);
      expect(mocks.openExternalSafe).not.toHaveBeenCalled();
    });

    it('blocks navigation to another origin and opens it in the default browser', () => {
      const webContents = createPolicyWindow();

      expect(webContents.navigate('will-navigate', 'https://evil.example/page')).toBe(true);
      expect(webContents.navigate('will-redirect', 'https://evil.example/redirect')).toBe(true);
      expect(mocks.openExternalSafe).toHaveBeenCalledWith('https://evil.example/page');
      expect(mocks.openExternalSafe).toHaveBeenCalledWith('https://evil.example/redirect');
    });

    it('does not treat a same-host link on another scheme as internal', () => {
      const webContents = createPolicyWindow();

      expect(webContents.navigate('will-navigate', 'https://jetstream/client/index.html')).toBe(true);
    });

    it('blocks an unparseable navigation target without opening anything', () => {
      const webContents = createPolicyWindow();

      expect(webContents.navigate('will-navigate', 'not a url')).toBe(true);
      expect(mocks.openExternalSafe).not.toHaveBeenCalled();
    });
  });

  describe('window.open', () => {
    it('allows same-origin routes, such as Query Results in a new tab, with the app window config', () => {
      const webContents = createPolicyWindow();

      const result = webContents.openHandler({ url: 'app://jetstream/client/index.html#/query/results' });

      expect(result).toMatchObject({ action: 'allow', overrideBrowserWindowOptions: { show: true, privileged: true } });
    });

    it('sends external links to the default browser and denies the popup', () => {
      const webContents = createPolicyWindow();

      expect(webContents.openHandler({ url: 'https://docs.getjetstream.app/' })).toEqual({ action: 'deny' });
      expect(mocks.openExternalSafe).toHaveBeenCalledWith('https://docs.getjetstream.app/');
    });

    it('denies a popup whose url cannot be parsed', () => {
      const webContents = createPolicyWindow();

      expect(webContents.openHandler({ url: '::::' })).toEqual({ action: 'deny' });
      expect(mocks.openExternalSafe).not.toHaveBeenCalled();
    });

    it('opens the Salesforce frontdoor login in the default browser instead of a popup', async () => {
      mocks.getFrontdoorLoginUrl.mockResolvedValue('https://acme.my.salesforce.com/secur/frontdoor.jsp?sid=1');
      mocks.initApiConnection.mockReturnValue({ jetstreamConn: { org: { getFrontdoorLoginUrl: mocks.getFrontdoorLoginUrl } } });
      const webContents = createPolicyWindow();

      const result = webContents.openHandler({
        url: `app://jetstream/static/sfdc/login?${HTTP.HEADERS.X_SFDC_ID}=org-1&returnUrl=%2Flightning%2Fsetup`,
      });

      expect(result).toEqual({ action: 'deny' });
      expect(mocks.initApiConnection).toHaveBeenCalledWith('org-1');
      expect(mocks.getFrontdoorLoginUrl).toHaveBeenCalledWith('/lightning/setup');
      await vi.waitFor(() =>
        expect(mocks.openExternalSafe).toHaveBeenCalledWith('https://acme.my.salesforce.com/secur/frontdoor.jsp?sid=1'),
      );
    });
  });

  it('denies the frontdoor popup without throwing when the org cannot be loaded', () => {
    mocks.initApiConnection.mockImplementationOnce(() => {
      throw new Error('Your saved orgs could not be read.');
    });
    const webContents = createPolicyWindow();

    const result = webContents.openHandler({ url: `app://jetstream/static/sfdc/login?${HTTP.HEADERS.X_SFDC_ID}=org-1` });

    expect(result).toEqual({ action: 'deny' });
    expect(mocks.openExternalSafe).not.toHaveBeenCalled();
  });

  describe('child windows', () => {
    it('blocks a child window from navigating to an external page', () => {
      const child = createChild(createPolicyWindow());

      expect(child.navigate('will-navigate', 'https://evil.example/')).toBe(true);
      expect(child.navigate('will-redirect', 'https://evil.example/')).toBe(true);
      expect(mocks.openExternalSafe).toHaveBeenCalledWith('https://evil.example/');
    });

    it('still lets a child window navigate within the app', () => {
      const child = createChild(createPolicyWindow());

      expect(child.navigate('will-navigate', 'app://jetstream/client/index.html#/load')).toBe(false);
    });

    it('applies the popup policy to a child window', () => {
      const child = createChild(createPolicyWindow());

      expect(child.openHandler({ url: 'https://evil.example/' })).toEqual({ action: 'deny' });
      expect(child.openHandler({ url: 'app://jetstream/client/index.html#/query' }).action).toBe('allow');
    });

    it('applies the policy to a window opened by a child window', () => {
      const grandchild = createChild(createChild(createPolicyWindow()));

      expect(grandchild.navigate('will-navigate', 'https://evil.example/')).toBe(true);
    });
  });
});
