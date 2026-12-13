import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAppCspDirectives,
  buildAppStyleNonceReportOnlyDirectives,
  buildCspDirectives,
  buildGooglePickerRelayCspDirectives,
  buildHstsConfig,
  isStyleNonceReportOnlyEnabled,
  removeOpenerPolicyForPopupPages,
} from '../security-headers';

const apiConfigMock = vi.hoisted(() => ({
  ENV: {
    ENVIRONMENT: 'staging',
    STAGE: 'staging',
    JETSTREAM_SERVER_URL: 'https://staging.jetstream-app.com',
  },
}));

vi.mock('@jetstream/api-config', () => apiConfigMock);

describe('security headers', () => {
  const res = { locals: { cspNonce: 'test-nonce' } };
  const resolve = (sources: unknown) =>
    (sources as Array<string | ((req: unknown, response: typeof res) => string)>).map((source) =>
      typeof source === 'function' ? source({}, res) : source,
    );

  beforeEach(() => {
    apiConfigMock.ENV.ENVIRONMENT = 'staging';
    apiConfigMock.ENV.STAGE = 'staging';
    apiConfigMock.ENV.JETSTREAM_SERVER_URL = 'https://staging.jetstream-app.com';
  });

  it('enables HSTS for HTTPS staging without preload', () => {
    expect(buildHstsConfig()).toEqual({
      maxAge: 31_536_000,
      includeSubDomains: true,
      preload: false,
    });
  });

  it('enables HSTS preload only for the canonical production host', () => {
    apiConfigMock.ENV.ENVIRONMENT = 'production';
    apiConfigMock.ENV.JETSTREAM_SERVER_URL = 'https://getjetstream.app';

    expect(buildHstsConfig()).toEqual({
      maxAge: 31_536_000,
      includeSubDomains: true,
      preload: true,
    });
  });

  it('does not enable HSTS for non-HTTPS local development', () => {
    apiConfigMock.ENV.ENVIRONMENT = 'development';
    apiConfigMock.ENV.JETSTREAM_SERVER_URL = 'http://localhost:3333';

    expect(buildHstsConfig()).toBe(false);
  });

  it('defines explicit CSP directives with script nonce and Monaco-compatible style rules', () => {
    const directives = buildCspDirectives(['accounts.google.com']);
    const scriptSrc = directives.scriptSrc as Array<string | ((req: unknown, res: { locals: { cspNonce: string } }) => string)>;
    const nonceDirective = scriptSrc.find((directive) => typeof directive === 'function');

    expect(directives.defaultSrc).toEqual(["'self'"]);
    expect(directives.formAction).toContain('https://accounts.google.com');
    expect(directives.formAction).toContain('https://billing.getjetstream.app');
    expect(directives.formAction).toContain('https://billing.stripe.com');
    expect(directives.frameAncestors).toContain('accounts.google.com');
    expect(directives.fontSrc).not.toContain("'unsafe-inline'");
    expect(directives.frameSrc).toContain('https://*.googleapis.com');
    expect(directives.manifestSrc).toEqual(["'self'", 'https://*.cloudflareaccess.com']);
    expect(directives.objectSrc).toEqual(["'none'"]);
    expect(directives.scriptSrcAttr).toEqual(["'none'"]);
    expect(directives.styleSrc).toEqual(["'self'", "'unsafe-inline'"]);
    expect(directives.styleSrcElem).toEqual(["'self'", "'unsafe-inline'"]);
    expect(nonceDirective).toBeTypeOf('function');
    expect(typeof nonceDirective === 'function' ? nonceDirective({}, { locals: { cspNonce: 'test-nonce' } }) : null).toBe(
      "'nonce-test-nonce'",
    );
    expect(directives.styleSrcAttr).toEqual(["'unsafe-inline'"]);
  });

  it('uses a nonce + host-allowlist script-src on the shared/landing policy (NOT strict-dynamic)', () => {
    // strict-dynamic would disable 'self' and block the statically-exported Next.js landing's
    // un-nonced /_next/static chunks, so the landing must keep 'self' + the host allowlist.
    const directives = buildCspDirectives();
    const scriptSrc = directives.scriptSrc as string[];
    expect(scriptSrc).not.toContain("'strict-dynamic'");
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain('https://*.js.stripe.com');
    // No 'strict-dynamic' here, so every listed host is live. Google's script hosts serve JSONP endpoints,
    // and the landing and auth pages load no Google script, so none may be allowlisted.
    expect(scriptSrc.filter((source) => typeof source === 'string' && /google|gstatic/.test(source))).toEqual([]);
    // blob: must NOT be a script source on any policy — blob: workers resolve via worker-src/child-src
    // instead, so blob: stays out of script-src where it would be a page-level script sink.
    expect(scriptSrc).not.toContain('blob:');
    expect(directives.workerSrc).toContain('blob:');
    expect(directives.childSrc).toContain('blob:');
  });

  it('uses a strict-dynamic script-src with a host-allowlist fallback on the /app policy', () => {
    const scriptSrc = buildAppCspDirectives().scriptSrc as string[];
    expect(scriptSrc).toContain("'strict-dynamic'");
    // Browsers without strict-dynamic support fall back to the shared third-party host
    // allowlist rather than a blanket https: scheme source; blob: is never a script source.
    expect(scriptSrc).not.toContain('https:');
    expect(scriptSrc).not.toContain('blob:');
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain('https://js.stripe.com');
    // Google Sign-In and the Google API loader, as specific hosts rather than wildcards
    expect(scriptSrc).toContain('https://accounts.google.com');
    expect(scriptSrc).toContain('https://apis.google.com');
    expect(scriptSrc.filter((source) => typeof source === 'string' && /\*\.(google|gstatic)/.test(source))).toEqual([]);
    // Nothing in the app loads Google Maps
    expect(JSON.stringify(buildAppCspDirectives())).not.toContain('maps.googleapis.com');
  });

  it('builds a tighter /app img-src that drops legacy/landing-only hosts but keeps app hosts', () => {
    const appDirectives = buildAppCspDirectives(['accounts.google.com']);
    const sharedDirectives = buildCspDirectives(['accounts.google.com']);
    const appImgSrc = appDirectives.imgSrc as string[];

    // Excluded from /app: legacy Auth0 avatar hosts + landing CMS
    expect(appImgSrc).not.toContain('https://*.gravatar.com');
    expect(appImgSrc).not.toContain('https://*.githubusercontent.com');
    expect(appImgSrc).not.toContain('https://*.wp.com');
    expect(appImgSrc).not.toContain('https://*.ctfassets.net');
    // Images moved from Cloudinary to libs/shared/assets, served same-origin under /assets/images
    expect(appImgSrc).not.toContain('https://*.cloudinary.com');

    // Retained for /app: hosts the app actually loads images from
    expect(appImgSrc).toContain('https://*.googleusercontent.com');
    expect(appImgSrc).toContain('https://*.salesforce.com');

    // The shared (landing) policy still includes them
    expect(sharedDirectives.imgSrc as string[]).toContain('https://*.gravatar.com');
    // frame-ancestors unchanged by the /app helper
    expect(appDirectives.frameAncestors).toEqual(sharedDirectives.frameAncestors);
  });

  it('replaces the broad Google wildcards in /app frame-src and connect-src with specific hosts', () => {
    const appDirectives = buildAppCspDirectives();
    const sharedDirectives = buildCspDirectives();
    const appFrameSrc = appDirectives.frameSrc as string[];
    const appConnectSrc = appDirectives.connectSrc as string[];

    // /app drops the broad Google wildcards...
    expect(appFrameSrc).not.toContain('https://*.google.com');
    expect(appFrameSrc).not.toContain('https://*.googleapis.com');
    expect(appConnectSrc).not.toContain('https://*.google.com');
    expect(appConnectSrc).not.toContain('https://*.googleapis.com');

    // ...and uses the specific Google hosts the app/picker actually needs
    expect(appFrameSrc).toContain('https://docs.google.com');
    expect(appFrameSrc).toContain('https://drive.google.com');
    expect(appConnectSrc).toContain('https://www.googleapis.com');
    expect(appConnectSrc).toContain('https://oauth2.googleapis.com');

    // Non-Google sources are retained on /app
    expect(appConnectSrc).toContain('https://api.stripe.com');
    // release-notes.json for the in-app "What's New" popover
    expect(appConnectSrc).toContain('https://docs.getjetstream.app');

    // The shared (landing) policy keeps the broad wildcards
    expect(sharedDirectives.frameSrc as string[]).toContain('https://*.google.com');
    expect(sharedDirectives.connectSrc as string[]).toContain('https://*.googleapis.com');
  });

  describe('style nonce report-only trial', () => {
    it('allows style elements by nonce only, without unsafe-inline or another origin', () => {
      const directives = buildAppStyleNonceReportOnlyDirectives();

      expect(resolve(directives.styleSrc)).toEqual(["'self'", "'nonce-test-nonce'"]);
      expect(resolve(directives.styleSrcElem)).toEqual(["'self'", "'nonce-test-nonce'"]);
      expect(directives.styleSrcAttr).toEqual(["'unsafe-inline'"]);
    });

    it('otherwise matches the enforced /app policy, minus directives a report-only policy ignores', () => {
      const enforced = buildAppCspDirectives();
      const reportOnly = buildAppStyleNonceReportOnlyDirectives();
      const ignoredInReportOnly = ['frameAncestors', 'upgradeInsecureRequests'];
      const trialDirectives = ['styleSrc', 'styleSrcElem'];

      expect(Object.keys(reportOnly).sort()).toEqual(
        Object.keys(enforced)
          .filter((directive) => !ignoredInReportOnly.includes(directive))
          .sort(),
      );
      expect(reportOnly.reportUri).toBeDefined();
      Object.keys(reportOnly)
        .filter((directive) => !trialDirectives.includes(directive))
        .forEach((directive) => expect(reportOnly[directive]).toEqual(enforced[directive]));
    });

    it.each([
      ['staging', true],
      ['development', true],
      ['production', false],
    ])('is sent when the stage is %s: %s', (stage, expected) => {
      apiConfigMock.ENV.STAGE = stage;

      expect(isStyleNonceReportOnlyEnabled()).toBe(expected);
    });
  });

  describe('Google Picker relay policy', () => {
    it('allows only the Google hosts the relay pages load and no scheme-wide sources', () => {
      const directives = buildGooglePickerRelayCspDirectives();

      expect(resolve(directives.scriptSrc)).toEqual([
        "'self'",
        'https://apis.google.com',
        'https://accounts.google.com',
        "'nonce-test-nonce'",
      ]);
      expect(directives.styleSrc).toEqual(["'self'", "'unsafe-inline'"]);
      expect(directives.fontSrc).toEqual(["'self'", 'data:']);
      expect(directives.reportUri).toBeDefined();
      Object.values(directives)
        .flat()
        .filter((source) => typeof source === 'string')
        .forEach((source) => expect(source).not.toBe('https:'));
    });
  });

  // Helmet validates directives when the middleware is created and again per request for nonce functions,
  // so this fails if a Helmet upgrade stops accepting a value shape one of our policies relies on.
  describe.each(['development', 'staging', 'production'])('Helmet accepts every policy in %s', (environment) => {
    const policies = {
      shared: buildCspDirectives,
      app: buildAppCspDirectives,
      appStyleNonceReportOnly: buildAppStyleNonceReportOnlyDirectives,
      googlePickerRelay: buildGooglePickerRelayCspDirectives,
    };

    it.each(Object.keys(policies) as Array<keyof typeof policies>)('%s', (policyName) => {
      apiConfigMock.ENV.ENVIRONMENT = environment;
      const headers = new Map<string, string>();
      const response = {
        ...res,
        setHeader: (name: string, value: string) => headers.set(name, value),
        removeHeader: vi.fn(),
      } as unknown as Response;
      const next = vi.fn();

      helmet({
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
        contentSecurityPolicy: { useDefaults: false, directives: policies[policyName]() },
        hsts: buildHstsConfig(),
      })({} as Request, response, next as NextFunction);

      expect(next).toHaveBeenCalledWith();
      const contentSecurityPolicy = headers.get('Content-Security-Policy');
      expect(contentSecurityPolicy).toContain("default-src 'self'");
      expect(contentSecurityPolicy).toContain("'nonce-test-nonce'");
      expect(headers.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
    });
  });

  describe('removeOpenerPolicyForPopupPages', () => {
    function run(path: string) {
      const res = { removeHeader: vi.fn() };
      const next = vi.fn();
      removeOpenerPolicyForPopupPages({ path } as Request, res as unknown as Response, next as NextFunction);
      return { removeHeader: res.removeHeader, next };
    }

    it.each([
      '/oauth/sfdc/auth',
      '/oauth/sfdc/callback',
      '/oauth-link/',
      '/canvas/callback',
      '/canvas-auth/',
      '/web-extension/google-picker',
      '/desktop-app/google-picker/',
    ])('sends %s without COOP so the popup keeps its opener', (path) => {
      const { removeHeader, next } = run(path);

      expect(removeHeader).toHaveBeenCalledWith('Cross-Origin-Opener-Policy');
      expect(next).toHaveBeenCalledOnce();
    });

    it.each(['/', '/app', '/app/query', '/api/me', '/auth/login/', '/web-extension/auth', '/oauthx'])('keeps COOP on %s', (path) => {
      const { removeHeader, next } = run(path);

      expect(removeHeader).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledOnce();
    });
  });
});
