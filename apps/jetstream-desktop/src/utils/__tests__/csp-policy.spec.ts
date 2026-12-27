import { beforeEach, describe, expect, it, vi } from 'vitest';

const environment = vi.hoisted(() => ({
  ENV: { ENVIRONMENT: 'production' },
  SERVER_URL: new URL('https://server.test'),
}));

vi.mock('electron', () => ({ app: { isPackaged: true } }));
vi.mock('../../config/environment', () => environment);
vi.mock('../../services/menu.service', () => ({ initAppMenu: vi.fn() }));

async function getDirective(name: string) {
  const { getCspPolicy } = await import('../utils');
  const directive = getCspPolicy()
    .split('; ')
    .map((value) => value.split(' '))
    .find(([directiveName]) => directiveName === name);
  return directive?.slice(1);
}

describe('getCspPolicy', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('only allows scripts from files in a release build', async () => {
    environment.ENV.ENVIRONMENT = 'production';

    expect(await getDirective('script-src')).toEqual([`'self'`, 'https://*.google.com']);
    expect(await getDirective('script-src-attr')).toEqual([`'none'`]);
  });

  it('allows the inline script the dev server injects in local development', async () => {
    environment.ENV.ENVIRONMENT = 'development';

    expect(await getDirective('script-src')).toContain(`'unsafe-inline'`);
    expect(await getDirective('script-src-attr')).toEqual([`'none'`]);
  });
});
