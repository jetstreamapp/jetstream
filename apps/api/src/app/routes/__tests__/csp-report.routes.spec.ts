import { logger } from '@jetstream/api-config';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { getPolicyIfBlockedHostWasAllowed, isInjectedByBrowserOrProxy, routes } from '../csp-report.routes';

// vitest hoists this above the imports. The route module builds a rate limiter on import, which would otherwise load the real
// environment config
vi.mock('@jetstream/api-config', () => ({
  createRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  ENV: {},
  logger: { warn: vi.fn() },
}));

describe('isInjectedByBrowserOrProxy', () => {
  it.each([
    [{ blockedUri: 'ms-browser-extension', effectiveDirective: 'font-src' }],
    [{ blockedUri: 'inline', sourceFile: 'moz-extension', effectiveDirective: 'script-src-elem' }],
    [{ blockedUri: 'inline', sourceFile: 'chrome-extension://abc/content.js', effectiveDirective: 'script-src-elem' }],
    [{ blockedUri: 'inline', sourceFile: 'sandbox eval code', effectiveDirective: 'script-src-elem' }],
    [{ blockedUri: 'blob', effectiveDirective: 'img-src' }],
    [{ blockedUri: 'https://stylesheets.pixiebrix.com/foundever/fonts/a.woff2', effectiveDirective: 'font-src' }],
    [{ blockedUri: 'https://gateway.zscloud.net', effectiveDirective: 'frame-src' }],
  ])('treats %j as injected', (report) => {
    expect(isInjectedByBrowserOrProxy(report)).toBe(true);
  });

  it.each([
    [{ blockedUri: 'inline', sourceFile: 'https://getjetstream.app/index-abc.js', effectiveDirective: 'script-src-attr' }],
    [{ blockedUri: 'blob', sourceFile: 'https://getjetstream.app/app', effectiveDirective: 'img-src' }],
    [{ blockedUri: 'https://challenges.cloudflare.com/turnstile/v0/api.js', effectiveDirective: 'script-src-elem' }],
    [{ blockedUri: 'eval', effectiveDirective: 'script-src' }],
  ])('keeps %j', (report) => {
    expect(isInjectedByBrowserOrProxy(report)).toBe(false);
  });
});

describe('getPolicyIfBlockedHostWasAllowed', () => {
  const policy = "default-src 'self'; script-src 'self' https://challenges.cloudflare.com";

  it('returns the policy when it lists the host that was blocked', () => {
    expect(getPolicyIfBlockedHostWasAllowed('https://challenges.cloudflare.com/turnstile/v0/api.js', policy)).toBe(policy);
  });

  it('returns nothing when the blocked host is not in the policy', () => {
    expect(getPolicyIfBlockedHostWasAllowed('https://evil.example/x.js', policy)).toBeUndefined();
  });

  it.each([['inline'], ['eval'], [undefined]])('returns nothing for the non-url value %s', (blockedUri) => {
    expect(getPolicyIfBlockedHostWasAllowed(blockedUri, policy)).toBeUndefined();
  });

  it('bounds the length of a very long policy', () => {
    const longPolicy = `${policy} ${'a'.repeat(10_000)}`;
    expect(getPolicyIfBlockedHostWasAllowed('https://challenges.cloudflare.com/x.js', longPolicy)?.length).toBe(4000);
  });
});

describe('logged blocked URI', () => {
  it.each([
    ['https://example.com/callback?code=secret#token', 'https://example.com/callback'],
    ['https://example.com?code=secret', 'https://example.com'],
    ['inline', 'inline'],
    ['blob', 'blob'],
  ])('logs %s as %s', async (blockedUri, expected) => {
    vi.mocked(logger.warn).mockClear();
    const server = express().use(routes).listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://localhost:${port}/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/csp-report' },
        body: JSON.stringify({ 'csp-report': { 'blocked-uri': blockedUri, 'effective-directive': 'connect-src' } }),
      });
      expect(response.status).toBe(204);
    } finally {
      server.close();
    }
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ blockedUri: expected }), '[CSP][VIOLATION]');
  });
});
