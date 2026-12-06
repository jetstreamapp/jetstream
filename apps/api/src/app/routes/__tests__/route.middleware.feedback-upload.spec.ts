/**
 * Runs the real multer middleware over HTTP: the schema guard only sees the body after multer has built it, so the
 * sparse-array defence has to hold during multipart parsing as well.
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { feedbackUploadMiddleware } from '../route.middleware';

vi.mock('../../db/user.db', () => ({ checkUserEntitlement: vi.fn(), findActiveTeamAccessProfile: vi.fn() }));
vi.mock('../../db/salesforce-org.db', () => ({ findByUniqueId_UNSAFE: vi.fn() }));

describe('feedbackUploadMiddleware', () => {
  let server: ReturnType<express.Express['listen']> | undefined;

  afterEach(async () => {
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
  });

  async function postFeedback(fields: [string, string][]) {
    const app = express();
    app.post('/feedback', feedbackUploadMiddleware.array('screenshots', 5), (req, res) => {
      const filenames: unknown = req.body.filenames;
      res.json({ filenamesLength: Array.isArray(filenames) ? filenames.length : null });
    });
    app.use(((err, _req, res, _next) => {
      res.status(400).json({ code: err.code });
    }) as express.ErrorRequestHandler);
    server = app.listen(0);
    await new Promise((resolve) => server?.once('listening', resolve));

    const formData = new FormData();
    fields.forEach(([name, value]) => formData.append(name, value));
    return await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/feedback`, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(5000),
    });
  }

  it('accepts the repeated `filenames` fields the clients send', async () => {
    const response = await postFeedback([
      ['message', 'It broke'],
      ['filenames', 'one.png'],
      ['filenames', 'two.png'],
    ]);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ filenamesLength: 2 });
  });

  it.each(['filenames[4294967294]', 'filenames[0]', 'filenames[]', 'message[4294967294]', 'filenames[a][b]'])(
    'rejects the field name %s while parsing',
    async (fieldName) => {
      const response = await postFeedback([
        ['message', 'It broke'],
        [fieldName, 'x'],
      ]);

      expect(response.status).toBe(400);
    },
  );
});
