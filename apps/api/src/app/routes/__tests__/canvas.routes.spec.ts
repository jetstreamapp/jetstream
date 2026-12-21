import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import canvasRoutes from '../canvas.routes';

vi.mock('@jetstream/api-config', () => ({
  createRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  enrichRequestContext: vi.fn(),
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: {},
  ENV: {
    CANVAS_SENTRY_INGEST_ORIGIN: undefined,
    ENVIRONMENT: 'production',
    JETSTREAM_SERVER_URL: 'https://getjetstream.app',
    SFDC_ENCRYPTION_CACHE_MAX_ENTRIES: 100,
    SFDC_ENCRYPTION_CACHE_TTL_MS: 60_000,
  },
}));

vi.mock('../../controllers/canvas.controller', () => ({
  routeDefinition: {
    callbackHandler: {
      controllerFn: () => (_req: express.Request, res: express.Response) => res.status(200).send('callback-ok'),
    },
    appHandler: {
      controllerFn: () => (_req: express.Request, res: express.Response) => res.status(200).send('app-ok'),
    },
  },
}));

describe('canvasRoutes cache control', () => {
  let server: ReturnType<express.Express['listen']> | undefined;

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
  });

  async function startServer() {
    const app = express();
    app.use('/canvas', canvasRoutes);
    server = app.listen(0);
    await new Promise((resolve) => server?.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it.each([
    ['GET', '/canvas/app'],
    ['POST', '/canvas/app'],
    ['GET', '/canvas/callback'],
    ['POST', '/canvas/callback'],
  ])('sets Cache-Control: no-store headers on %s %s', async (method, path) => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}${path}`, { method });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    expect(response.headers.get('pragma')).toBe('no-cache');
    expect(response.headers.get('expires')).toBe('0');
  });

  it('does not apply API no-store cache headers to static /canvas asset requests', async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/canvas/nonexistent-asset.js`);

    expect(response.headers.get('cache-control')).toBeNull();
  });
});
