import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createRateLimit } from '../api-rate-limit.config';

/**
 * Two limiters chained on one route, as on the password reset route: an IP limiter followed by a limiter keyed on a
 * value from the request body. Each request gets unique prefixes so the in-memory stores never share counters.
 */
async function requestThroughLimiters({ innerStandardHeaders, bodyEmail }: { innerStandardHeaders?: boolean; bodyEmail: string }) {
  const suffix = Math.random().toString(36).slice(2);
  const app = express();
  app.use(express.json());
  app.post(
    '/reset',
    createRateLimit(`test_outer_${suffix}`, { limit: 20, windowMs: 60_000, keyGenerator: () => 'ip' }),
    createRateLimit(`test_inner_${suffix}`, {
      limit: 3,
      windowMs: 60_000,
      keyGenerator: (req) => `email:${req.body.email}`,
      ...(innerStandardHeaders === undefined ? {} : { standardHeaders: innerStandardHeaders }),
    }),
    (_req, res) => {
      res.json({ ok: true });
    },
  );
  const server = app.listen(0);
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  const send = () =>
    fetch(`http://127.0.0.1:${port}/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: bodyEmail }),
    });
  return { send };
}

const servers: ReturnType<ReturnType<typeof express>['listen']>[] = [];

afterEach(() => {
  servers.splice(0).forEach((server) => server.close());
});

describe('createRateLimit standard headers', () => {
  it('sends the standard headers by default', async () => {
    const { send } = await requestThroughLimiters({ bodyEmail: 'a@example.com' });
    const response = await send();
    expect(response.headers.get('ratelimit-remaining')).not.toBeNull();
  });

  it('reflects the IP limiter, not the per-email limiter, when the per-email limiter has headers off', async () => {
    const { send } = await requestThroughLimiters({ innerStandardHeaders: false, bodyEmail: 'a@example.com' });

    await send();
    const second = await send();

    // outer limit is 20: 2 requests used -> 18 left. The inner limit of 3 would have reported 1.
    expect(second.headers.get('ratelimit-remaining')).toBe('18');
    expect(second.headers.get('ratelimit-limit')).toBe('20');
  });

  it('would leak the per-email count over the IP limiter if the per-email limiter kept its headers', async () => {
    const { send } = await requestThroughLimiters({ bodyEmail: 'a@example.com' });

    await send();
    const second = await send();

    expect(second.headers.get('ratelimit-remaining')).toBe('1');
  });

  it('still enforces the per-email limit with headers off', async () => {
    const { send } = await requestThroughLimiters({ innerStandardHeaders: false, bodyEmail: 'a@example.com' });

    const statuses = [(await send()).status, (await send()).status, (await send()).status, (await send()).status];

    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});
