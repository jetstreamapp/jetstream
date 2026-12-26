/**
 * Mailgun relays bounce text from remote mail servers verbatim, and a single value longer than its column used to fail
 * the insert with a 500 - Mailgun retries 8 times and then drops the event. These tests lock in that every string is
 * clamped to its column size so the event is always stored.
 */
import crypto from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition } from '../mailgun-webhook.controller';

const SIGNING_KEY = 'test-signing-key';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  consumeOnceAsync: vi.fn(),
  cacheConstructorCalls: [] as Array<[string, number]>,
}));

vi.mock('@jetstream/api-config', async () => {
  const { createDbMock } = await import('../../db/__tests__/recorded-filters');
  const prisma = createDbMock();
  prisma.orm.public.MailgunWebhookEvent.create = mocks.create;
  return {
    ENV: { MAILGUN_WEBHOOK_SIGNING_KEY: 'test-signing-key' },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    prisma,
    DbCacheProvider: class {
      constructor(prefix: string, ttlMs: number) {
        mocks.cacheConstructorCalls.push([prefix, ttlMs]);
      }
      consumeOnceAsync = mocks.consumeOnceAsync;
    },
  };
});

vi.mock('@jetstream/auth/server', () => ({
  timingSafeStringCompare: (a: string, b: string) => a === b,
}));

const handler = routeDefinition.webhook.controllerFn();

function createSignedRequest(
  eventData: Record<string, unknown>,
  { timestamp = `${Math.floor(Date.now() / 1000)}`, token = crypto.randomUUID() }: { timestamp?: string; token?: string } = {},
) {
  const signature = crypto.createHmac('sha256', SIGNING_KEY).update(timestamp.concat(token)).digest('hex');
  const req = { body: Buffer.from(JSON.stringify({ signature: { timestamp, token, signature }, 'event-data': eventData })) } as any;
  return { req, timestamp, token, signature };
}

function createRequest(eventData: Record<string, unknown>) {
  return createSignedRequest(eventData).req;
}

function createResponse() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.send = vi.fn(() => res);
  res.end = vi.fn(() => res);
  return res;
}

const baseEventData = {
  id: 'event-id',
  event: 'failed',
  timestamp: 1_791_299_488,
  recipient: 'recipient@example.com',
};

describe('mailgunWebhookHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.consumeOnceAsync.mockResolvedValue(true);
    mocks.create.mockResolvedValue({});
  });

  it('rejects a payload whose timestamp is not numeric so the freshness check cannot be skipped', async () => {
    const token = crypto.randomUUID();
    const signature = crypto.createHmac('sha256', SIGNING_KEY).update(token).digest('hex');
    const req = {
      body: Buffer.from(JSON.stringify({ signature: { timestamp: '', token, signature }, 'event-data': baseEventData })),
    } as any;
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  describe('replay protection', () => {
    it('configures the replay token cache TTL to 30 minutes (2x the 15-minute timestamp window)', () => {
      expect(mocks.cacheConstructorCalls).toContainEqual(['mailgun:webhook-token', 30 * 60 * 1000]);
    });

    beforeEach(() => {
      // Behaves like the shared store: the first use of a key wins, every later use of the same key loses
      const consumedKeys = new Set<string>();
      mocks.consumeOnceAsync.mockImplementation(async (key: string) => {
        if (consumedKeys.has(key)) {
          return false;
        }
        consumedKeys.add(key);
        return true;
      });
    });

    it('stores a delivery once and rejects the same signed delivery when it is sent again', async () => {
      const { timestamp, token, signature } = createSignedRequest(baseEventData);
      const body = { signature: { timestamp, token, signature }, 'event-data': baseEventData };
      const firstResponse = createResponse();
      const replayResponse = createResponse();

      await handler({ body: Buffer.from(JSON.stringify(body)) } as any, firstResponse);
      await handler({ body: Buffer.from(JSON.stringify(body)) } as any, replayResponse);

      expect(firstResponse.status).toHaveBeenCalledWith(200);
      expect(replayResponse.status).toHaveBeenCalledWith(403);
      expect(replayResponse.send).toHaveBeenCalledWith('Token already used');
      expect(mocks.create).toHaveBeenCalledTimes(1);
    });

    it('keys the replay cache on the timestamp and the token together', async () => {
      const { req, timestamp, token } = createSignedRequest(baseEventData);

      await handler(req, createResponse());

      expect(mocks.consumeOnceAsync).toHaveBeenCalledExactlyOnceWith(`${timestamp}:${token}`);
    });

    it('accepts the same token under a different timestamp, since that is a different signed delivery', async () => {
      const token = crypto.randomUUID();
      const now = Math.floor(Date.now() / 1000);
      const firstResponse = createResponse();
      const secondResponse = createResponse();

      await handler(createSignedRequest(baseEventData, { token, timestamp: `${now}` }).req, firstResponse);
      await handler(createSignedRequest(baseEventData, { token, timestamp: `${now - 1}` }).req, secondResponse);

      expect(firstResponse.status).toHaveBeenCalledWith(200);
      expect(secondResponse.status).toHaveBeenCalledWith(200);
      expect(mocks.create).toHaveBeenCalledTimes(2);
    });

    it('rejects a correctly signed delivery outside the 15 minute window before spending a cache key', async () => {
      const staleTimestamp = `${Math.floor(Date.now() / 1000) - 16 * 60}`;
      const res = createResponse();

      await handler(createSignedRequest(baseEventData, { timestamp: staleTimestamp }).req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.send).toHaveBeenCalledWith('Invalid timestamp');
      expect(mocks.consumeOnceAsync).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
    });

    it('rejects a bad signature without spending a cache key, so a forger cannot burn a real delivery', async () => {
      const { timestamp, token } = createSignedRequest(baseEventData);
      const forged = { signature: { timestamp, token, signature: 'f'.repeat(64) }, 'event-data': baseEventData };
      const res = createResponse();

      await handler({ body: Buffer.from(JSON.stringify(forged)) } as any, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.send).toHaveBeenCalledWith('Invalid signature');
      expect(mocks.consumeOnceAsync).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
    });
  });

  it('clamps oversized free text to the column size instead of failing the insert', async () => {
    const res = createResponse();
    await handler(
      createRequest({
        ...baseEventData,
        message: { headers: { subject: 's'.repeat(5000), to: `${'t'.repeat(300)}@example.com` } },
        'delivery-status': { message: 'm'.repeat(5000), description: 'd'.repeat(2048), 'enhanced-code': '5.7.1' },
        envelope: { 'sending-ip': 'i'.repeat(60) },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const data = mocks.create.mock.calls[0][0];
    expect(data.subject).toHaveLength(2048);
    expect(data.subject.endsWith('…')).toBe(true);
    expect(data.deliveryMessage).toHaveLength(2048);
    expect(data.toAddress).toHaveLength(255);
    expect(data.envelopeSendingIp).toHaveLength(50);
    // Values that already fit are stored untouched
    expect(data.deliveryDescription).toBe('d'.repeat(2048));
    expect(data.deliveryEnhancedCode).toBe('5.7.1');
    expect(data.recipient).toBe('recipient@example.com');
  });

  it('measures and truncates by code point, matching how VARCHAR counts characters', async () => {
    const res = createResponse();
    await handler(
      createRequest({
        ...baseEventData,
        // 1500 emoji is 3000 UTF-16 code units but only 1500 characters, so it fits VARCHAR(2048)
        message: { headers: { subject: '😀'.repeat(1500) } },
        'delivery-status': { message: '😀'.repeat(3000) },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const data = mocks.create.mock.calls[0][0];
    expect(data.subject).toBe('😀'.repeat(1500));
    expect(Array.from(data.deliveryMessage)).toHaveLength(2048);
    expect(data.deliveryMessage).toBe(`${'😀'.repeat(2047)}…`);
  });

  it('stores verification email subjects without the code Mailgun echoes back', async () => {
    const res = createResponse();
    await handler(
      createRequest({
        ...baseEventData,
        event: 'delivered',
        message: { headers: { subject: 'Verify your identity on Jetstream - 123456' } },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const data = mocks.create.mock.calls[0][0];
    expect(data.subject).toBe('Verify your identity on Jetstream');
  });

  it('leaves optional fields that were not sent undefined', async () => {
    const res = createResponse();
    await handler(createRequest(baseEventData), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const data = mocks.create.mock.calls[0][0];
    expect(data.subject).toBeUndefined();
    expect(data.deliveryMessage).toBeUndefined();
    expect(data.recipientDomain).toBe('example.com');
  });
});
