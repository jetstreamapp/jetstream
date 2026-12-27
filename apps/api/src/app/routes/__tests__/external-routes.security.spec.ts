import { describe, expect, it, vi } from 'vitest';
import { routes as desktopRoutes } from '../desktop-app.routes';
import { routes as webExtRoutes } from '../web-extension-server.routes';

const mocks = vi.hoisted(() => {
  const authDesktop = vi.fn();
  const authDesktopRotation = vi.fn();
  const authWebExt = vi.fn();
  const authWebExtRotation = vi.fn();
  const verifyRecordSync = vi.fn();
  const dataSyncRateLimit = vi.fn();
  const feedbackRateLimit = vi.fn();
  const feedbackUpload = vi.fn();
  const checkTokenExchangeRequest = vi.fn();

  return {
    authDesktop,
    authDesktopRotation,
    authWebExt,
    authWebExtRotation,
    verifyRecordSync,
    dataSyncRateLimit,
    feedbackRateLimit,
    feedbackUpload,
    checkTokenExchangeRequest,
    verifyEntitlement: vi.fn((entitlement: string) => (entitlement === 'recordSync' ? verifyRecordSync : vi.fn())),
    getExternalAuthMiddleware: vi.fn((audience: string, opts?: { supportsTokenRotation?: boolean }) => {
      if (audience === 'desktop') {
        return opts?.supportsTokenRotation ? authDesktopRotation : authDesktop;
      }
      return opts?.supportsTokenRotation ? authWebExtRotation : authWebExt;
    }),
  };
});

vi.mock('@jetstream/api-config', () => ({
  createRateLimit: () => vi.fn(),
  ENV: {
    JETSTREAM_SERVER_URL: 'https://api.test',
    JETSTREAM_CLIENT_URL: 'https://app.test',
  },
}));

vi.mock('../../services/external-auth.service', () => ({
  AUDIENCE_DESKTOP: 'desktop',
  AUDIENCE_WEB_EXT: 'web-ext',
  addDeviceIdToLocals: vi.fn(),
  getExternalAuthMiddleware: mocks.getExternalAuthMiddleware,
}));

vi.mock('../route.middleware', () => ({
  checkTokenExchangeRequest: mocks.checkTokenExchangeRequest,
  dataSyncRateLimit: mocks.dataSyncRateLimit,
  deprecatedRouteMiddleware: vi.fn(),
  feedbackRateLimit: mocks.feedbackRateLimit,
  feedbackUploadMiddleware: { array: () => mocks.feedbackUpload },
  verifyEntitlement: mocks.verifyEntitlement,
}));

vi.mock('../../controllers/user-feedback.controller', () => ({
  sendUserFeedbackEmail: vi.fn(),
}));

vi.mock('../../controllers/desktop-app.controller', () => {
  const stub = () => ({ controllerFn: () => vi.fn() });
  return {
    routeDefinition: {
      initAuthMiddleware: stub(),
      initSession: stub(),
      verifyToken: stub(),
      logout: stub(),
      dataSyncPull: stub(),
      dataSyncPush: stub(),
      dataSyncPullV2: stub(),
      dataSyncSyncV2: stub(),
      notifications: stub(),
    },
  };
});

vi.mock('../../controllers/web-extension.controller', () => {
  const stub = () => ({ controllerFn: () => vi.fn() });
  return {
    routeDefinition: {
      initAuthMiddleware: stub(),
      initSession: stub(),
      verifyToken: stub(),
      logout: stub(),
      dataSyncPull: stub(),
      dataSyncPush: stub(),
      dataSyncPullV2: stub(),
      dataSyncSyncV2: stub(),
    },
  };
});

function getRouteHandles(
  router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } }> },
  method: string,
  path: string,
) {
  const layer = router.stack.find((item) => item.route?.path === path && item.route.methods[method]);
  expect(layer, `Expected route ${method.toUpperCase()} ${path} to exist`).toBeDefined();
  return layer!.route!.stack.map((s) => s.handle);
}

describe('desktop-app & web-extension route middleware security ordering', () => {
  const DATA_SYNC_ROUTES: Array<[string, string]> = [
    ['get', '/data-sync/pull'],
    ['post', '/data-sync/push'],
    ['get', '/data-sync/v2/pull'],
    ['post', '/data-sync/v2/sync'],
  ];

  it.each([
    ['desktop', desktopRoutes],
    ['web-extension', webExtRoutes],
  ])('%s token exchange checks the browser session before the handler runs', (_name, router) => {
    const handles = getRouteHandles(router as never, 'post', '/auth/session');

    // rate limit -> check -> handler
    expect(handles).toHaveLength(3);
    expect(handles[1]).toBe(mocks.checkTokenExchangeRequest);
  });

  it.each(DATA_SYNC_ROUTES)(
    'desktop %s %s enforces authMiddleware -> dataSyncRateLimit -> verifyEntitlement(recordSync)',
    (method, path) => {
      const handles = getRouteHandles(desktopRoutes as never, method, path);
      const authIdx = handles.indexOf(mocks.authDesktop);
      const entIdx = handles.indexOf(mocks.verifyRecordSync);
      const rlIdx = handles.indexOf(mocks.dataSyncRateLimit);

      expect(authIdx).toBeGreaterThanOrEqual(0);
      expect(rlIdx).toBeGreaterThan(authIdx);
      expect(entIdx).toBeGreaterThan(rlIdx);
    },
  );

  it.each(DATA_SYNC_ROUTES)(
    'web-extension %s %s enforces authMiddleware -> dataSyncRateLimit -> verifyEntitlement(recordSync)',
    (method, path) => {
      const handles = getRouteHandles(webExtRoutes as never, method, path);
      const authIdx = handles.indexOf(mocks.authWebExt);
      const entIdx = handles.indexOf(mocks.verifyRecordSync);
      const rlIdx = handles.indexOf(mocks.dataSyncRateLimit);

      expect(authIdx).toBeGreaterThanOrEqual(0);
      expect(rlIdx).toBeGreaterThan(authIdx);
      expect(entIdx).toBeGreaterThan(rlIdx);
    },
  );

  it('desktop POST /feedback runs authMiddleware before feedbackRateLimit', () => {
    const handles = getRouteHandles(desktopRoutes as never, 'post', '/feedback');
    const authIdx = handles.indexOf(mocks.authDesktop);
    const rlIdx = handles.indexOf(mocks.feedbackRateLimit);

    expect(authIdx).toBeGreaterThanOrEqual(0);
    expect(rlIdx).toBeGreaterThan(authIdx);
  });

  it('web-extension POST /feedback runs authMiddleware before feedbackRateLimit', () => {
    const handles = getRouteHandles(webExtRoutes as never, 'post', '/feedback');
    const authIdx = handles.indexOf(mocks.authWebExt);
    const rlIdx = handles.indexOf(mocks.feedbackRateLimit);

    expect(authIdx).toBeGreaterThanOrEqual(0);
    expect(rlIdx).toBeGreaterThan(authIdx);
  });
});
