import { HTTP } from '@jetstream/shared/constants';
import { raw } from 'body-parser';
import express from 'express';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { gzipBodyPassthrough } from '../gzip-body-passthrough.middleware';

const CSV = 'Name\nAcme\nGlobex\n';

/** Mirrors main.ts: passthrough first, then the global parser that rejects every Content-Encoding */
function createServer(limitBytes = 1024) {
  const app = express();
  app.post('/api/bulk/:jobId', gzipBodyPassthrough({ limitBytes }));
  app.use(raw({ limit: '30mb', type: ['text/csv'], inflate: false }));
  app.post('/api/bulk/:jobId', (req, res) => {
    res.json({
      isBuffer: Buffer.isBuffer(req.body),
      bodyBase64: Buffer.isBuffer(req.body) ? req.body.toString('base64') : null,
    });
  });
  app.use((err: { status?: number; type?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ type: err.type });
  });
  return new Promise<{ url: string; close: () => void }>((resolve) => {
    const server = app.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

function post(url: string, body: BodyInit, headers: Record<string, string>) {
  return fetch(`${url}/api/bulk/750000000000001`, { method: 'POST', body, headers });
}

describe('gzipBodyPassthrough', () => {
  let server: Awaited<ReturnType<typeof createServer>>;

  afterEach(() => {
    server?.close();
  });

  test('passes gzipped csv through as the original compressed bytes', async () => {
    server = await createServer();
    const compressed = gzipSync(CSV);
    const response = await post(server.url, compressed, {
      [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV,
      [HTTP.HEADERS.CONTENT_ENCODING]: 'gzip',
    });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.isBuffer).toBe(true);
    expect(Buffer.from(result.bodyBase64, 'base64').equals(compressed)).toBe(true);
  });

  test('leaves uncompressed csv to the regular parser', async () => {
    server = await createServer();
    const response = await post(server.url, CSV, { [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(Buffer.from(result.bodyBase64, 'base64').toString('utf8')).toBe(CSV);
  });

  test('rejects a body that is not gzip', async () => {
    server = await createServer();
    const response = await post(server.url, CSV, {
      [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV,
      [HTTP.HEADERS.CONTENT_ENCODING]: 'gzip',
    });
    expect(response.status).toBe(400);
    expect((await response.json()).type).toBe('encoding.invalid');
  });

  test('rejects a compressed body over the limit', async () => {
    server = await createServer(16);
    const response = await post(server.url, gzipSync('x'.repeat(10_000) + CSV), {
      [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV,
      [HTTP.HEADERS.CONTENT_ENCODING]: 'gzip',
    });
    expect(response.status).toBe(413);
  });

  test('leaves other encodings to the global parser, which rejects them', async () => {
    server = await createServer();
    const response = await post(server.url, CSV, {
      [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV,
      [HTTP.HEADERS.CONTENT_ENCODING]: 'br',
    });
    expect(response.status).toBe(415);
  });

  test('rejects immediately based on Content-Length without attaching stream listeners or buffering', () => {
    const middleware = gzipBodyPassthrough({ limitBytes: 64 });
    const req = Object.assign(new EventEmitter(), {
      get: (header: string) => {
        const lower = header.toLowerCase();
        if (lower === 'content-encoding') return 'gzip';
        if (lower === 'content-length') return '65';
        return undefined;
      },
      is: (type: string) => type === 'text/csv',
    }) as unknown as express.Request;
    const next = vi.fn();

    middleware(req, {} as express.Response, next);

    expect(next).toHaveBeenCalledTimes(1);
    const err = next.mock.calls[0][0];
    expect(err).toMatchObject({ status: 413, type: 'entity.too.large' });
    expect(req.listenerCount('data')).toBe(0);
    expect(req.listenerCount('end')).toBe(0);
  });

  test('rejects a chunked gzip stream over the limit (no Content-Length) with 413', async () => {
    server = await createServer(16);
    const compressed = gzipSync('x'.repeat(10_000) + CSV);
    const { hostname, port } = new URL(server.url);

    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname,
          port,
          path: '/api/bulk/750000000000001',
          method: 'POST',
          headers: {
            [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV,
            [HTTP.HEADERS.CONTENT_ENCODING]: 'gzip',
            'Transfer-Encoding': 'chunked',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.write(compressed.subarray(0, 10));
      req.write(compressed.subarray(10));
      req.end();
    });

    expect(status).toBe(413);
  });

  test('stops buffering and rejects with 413 on stream overflow when Content-Length is absent', () => {
    const middleware = gzipBodyPassthrough({ limitBytes: 16 });
    const req = Object.assign(new EventEmitter(), {
      get: (header: string) => (header.toLowerCase() === 'content-encoding' ? 'gzip' : undefined),
      is: (type: string) => type === 'text/csv',
      body: undefined as unknown,
    }) as unknown as express.Request;
    const next = vi.fn();

    middleware(req, {} as express.Response, next);

    req.emit('data', Buffer.alloc(10, 0x1f));
    req.emit('data', Buffer.alloc(10, 0x8b)); // exceeds 16 bytes
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({ status: 413 });
    req.emit('error', new Error('connection closed'));
    req.emit('data', Buffer.alloc(100, 0x00));
    req.emit('end');

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({ status: 413, type: 'entity.too.large' });
    expect(req.body).toBeUndefined();
  });
});
