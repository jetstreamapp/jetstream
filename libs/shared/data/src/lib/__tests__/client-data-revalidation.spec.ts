import { HTTP } from '@jetstream/shared/constants';
import { SalesforceOrgUi } from '@jetstream/types';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeGlobal, describeSObject, queryAllWithCacheAndRevalidate } from '../client-data';
import { clearCacheForOrg, getCacheItemHttp, removeCacheItemsForOrg } from '../client-data-cache';
import { getDescribeCacheVersion } from '../client-data-cache-invalidation';
import { AxiosAdapterConfig, handleRequest, recheckCachedMetadata } from '../client-data-data-helper';
import { CachedMetadata, CachedMetadataChange, onCachedMetadataChanged, onUserReturned } from '../client-data-revalidation';
import { LocalStore, setLocalStore } from '../local-store';
import { errorMiddleware, onOrgActivity } from '../middleware';
import { createInMemoryStore } from './in-memory-local-store';

const LAST_MODIFIED = 'Thu, 24 Dec 2026 19:11:14 GMT';
const NEW_LAST_MODIFIED = 'Thu, 24 Dec 2026 20:00:00 GMT';
const NOT_FOUND_MESSAGE = 'The requested resource does not exist';
const THREE_DAYS_MS = 1000 * 60 * 60 * 24 * 3;

const request = { method: 'GET', url: '/api/describe/Account', params: { isTooling: false } };
const cachedRequest = { ...request, method: 'get' };
const metadata: CachedMetadata = { type: 'describeSObject', sobject: 'Account', isTooling: false };

interface ServerResponse {
  status?: number;
  headers?: Record<string, string>;
  body: unknown;
}

describe('background revalidation', () => {
  // Checks are remembered for the lifetime of the page, so each test uses its own org
  let testCount = 0;
  let org: SalesforceOrgUi;
  let store: LocalStore;
  /** Responses to conditional requests. Every other request gets the original describe. */
  const respondToCheck = vi.fn<() => Promise<ServerResponse>>();
  const adapter = vi.fn<(config: InternalAxiosRequestConfig) => Promise<AxiosResponse>>();

  const checkRequests = () =>
    adapter.mock.calls.map(([config]) => config).filter(({ headers }) => headers.has(HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE));

  const read = (skipRequestCache = false) =>
    handleRequest<{ name: string }>(request, {
      org,
      useCache: true,
      skipRequestCache,
      useQueryParamsInCacheKey: true,
      revalidateInBackground: metadata,
    });

  const getStoredItem = () => getCacheItemHttp<{ name: string }>(cachedRequest, org, true);

  /** Lets everything that is not waiting on a timer or on the test finish */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  const advanceTime = (ms: number) => vi.setSystemTime(Date.now() + ms);

  function createDeferredResponse() {
    let respond: (response: ServerResponse) => void = () => undefined;
    respondToCheck.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve)));
    return (response: ServerResponse) => respond(response);
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    org = { uniqueId: `org-${++testCount}` } as SalesforceOrgUi;
    store = createInMemoryStore();
    setLocalStore(store);
    respondToCheck.mockReset();
    respondToCheck.mockResolvedValue({ body: { data: {}, notModified: true } });
    adapter.mockReset();
    adapter.mockImplementation(async (config) => {
      const isCheck = config.headers.has(HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE);
      const {
        status = 200,
        headers = {},
        body,
      } = isCheck ? await respondToCheck() : { body: { data: { name: 'Account' }, lastModified: LAST_MODIFIED } };
      const response: AxiosResponse = { config, data: body, status, statusText: '', headers, request: {} };
      if (status >= 400) {
        throw new AxiosError(`Request failed with status code ${status}`, AxiosError.ERR_BAD_REQUEST, config, {}, response);
      }
      return response;
    });
    AxiosAdapterConfig.adapter = adapter;

    await read();
    advanceTime(1000);
  });

  afterEach(async () => {
    await settle();
    vi.useRealTimers();
    setLocalStore(null);
    AxiosAdapterConfig.adapter = undefined;
    errorMiddleware.length = 0;
  });

  it('does not check a response that did not come from the cache', async () => {
    await read(true);
    await settle();

    expect(checkRequests()).toHaveLength(0);
  });

  it('sends back the exact Last-Modified outside of the url, without delaying the read', async () => {
    const respond = createDeferredResponse();

    const { data, cache } = await read();

    expect(data).toEqual({ name: 'Account' });
    expect(cache).toBeDefined();
    await vi.waitFor(() => expect(checkRequests()).toHaveLength(1));
    const [{ method, url, params, headers }] = checkRequests();
    expect({ method, url, params }).toEqual(cachedRequest);
    expect(headers.get(HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE)).toBe(LAST_MODIFIED);
    expect(headers.get(HTTP.HEADERS.X_SFDC_ID)).toBe(org.uniqueId);
    expect(headers.has('If-Modified-Since')).toBe(false);
    respond({ body: { data: {}, notModified: true } });
  });

  it.each([
    ['describeSObject', () => describeSObject(org, 'Contact')],
    ['describeGlobal', () => describeGlobal(org)],
  ])('is used by %s', async (_, describeFn) => {
    adapter.mockImplementationOnce(async (config) => ({
      config,
      data: { data: { sobjects: [], childRelationships: [] }, lastModified: LAST_MODIFIED },
      status: 200,
      statusText: '',
      headers: {},
    }));
    await describeFn();
    await settle();
    expect(checkRequests()).toHaveLength(0);

    await describeFn();
    await settle();
    expect(checkRequests()).toHaveLength(1);
  });

  it('does not check an entry that has no Last-Modified', async () => {
    adapter.mockImplementationOnce(async (config) => ({
      config,
      data: { data: { name: 'Account' } },
      status: 200,
      statusText: '',
      headers: {},
    }));
    await read(true);
    await read();
    await settle();

    expect(checkRequests()).toHaveLength(0);
  });

  it('leaves the entry and its expiration alone when nothing changed', async () => {
    const before = await getStoredItem();
    const setItem = vi.spyOn(store, 'setItem');

    await read();
    await settle();

    expect(checkRequests()).toHaveLength(1);
    expect(setItem).not.toHaveBeenCalled();
    expect(await getStoredItem()).toEqual(before);
  });

  it('replaces the entry when the response changed, so the next read is current', async () => {
    respondToCheck.mockResolvedValueOnce({ body: { data: { name: 'Changed' }, lastModified: NEW_LAST_MODIFIED } });

    expect((await read()).data).toEqual({ name: 'Account' });
    await settle();

    expect(await getStoredItem()).toEqual({
      key: 'get|/api/describe/Account|isTooling=false',
      data: { name: 'Changed' },
      lastModified: NEW_LAST_MODIFIED,
      age: Date.now(),
      exp: Date.now() + THREE_DAYS_MS,
    });
    expect((await read()).data).toEqual({ name: 'Changed' });
    await settle();
    // The new entry was only just fetched
    expect(checkRequests()).toHaveLength(1);
  });

  // A server from before this feature ignores the header and sends the whole response without a Last-Modified
  it('accepts a response from a server that does not support conditional requests', async () => {
    respondToCheck.mockResolvedValueOnce({ body: { data: { name: 'Changed' } } });

    await read();
    await settle();

    const item = await getStoredItem();
    expect(item?.data).toEqual({ name: 'Changed' });
    expect(item).not.toHaveProperty('lastModified');
  });

  it('ignores a response without any data', async () => {
    respondToCheck.mockResolvedValueOnce({ body: { data: {} } });

    await read();
    await settle();

    expect((await getStoredItem())?.data).toEqual({ name: 'Account' });
  });

  describe('throttling', () => {
    it('checks an entry at most once per minute', async () => {
      await Promise.all([read(), read(), read()]);
      await settle();
      advanceTime(59_000);
      await read();
      await settle();
      expect(checkRequests()).toHaveLength(1);

      advanceTime(1_000);
      await read();
      await settle();
      expect(checkRequests()).toHaveLength(2);
    });

    it('does not start a second check while one is running, however long it takes', async () => {
      const respond = createDeferredResponse();
      await read();
      await settle();

      advanceTime(120_000);
      await read();
      await settle();
      expect(checkRequests()).toHaveLength(1);

      respond({ body: { data: {}, notModified: true } });
      await settle();
      await read();
      await settle();
      expect(checkRequests()).toHaveLength(2);
    });

    it.each([
      ['clearing the org', () => clearCacheForOrg(org)],
      ['removing the entry', () => removeCacheItemsForOrg(org, () => true)],
    ])('starts over after %s', async (_, invalidate) => {
      await read();
      await settle();
      expect(checkRequests()).toHaveLength(1);

      await invalidate();
      await read();
      await read();
      await settle();

      expect(checkRequests()).toHaveLength(2);
    });

    describe('with more checks than can run at the same time', () => {
      let responders: Array<() => void>;
      const respondToAll = () => responders.splice(0).forEach((respond) => respond());

      const readObjects = () =>
        Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            handleRequest({ method: 'GET', url: `/api/describe/Object${i}` }, { org, useCache: true, revalidateInBackground: metadata }),
          ),
        );

      beforeEach(async () => {
        responders = [];
        respondToCheck.mockImplementation(
          () => new Promise((resolve) => responders.push(() => resolve({ body: { data: {}, notModified: true } }))),
        );
        await readObjects();
        await readObjects();
        await settle();
        expect(checkRequests()).toHaveLength(3);
      });

      // The limit is shared by the whole page, so a check left waiting would hold up the next test
      afterEach(async () => {
        respondToAll();
        await settle();
        respondToAll();
      });

      it('sends the others once there is room', async () => {
        respondToAll();
        await settle();

        expect(checkRequests()).toHaveLength(5);
      });

      it.each([
        ['their entries are removed', () => clearCacheForOrg(org)],
        ['the user changes', () => setLocalStore(createInMemoryStore())],
      ])('does not send the others if %s while they wait', async (_, change) => {
        await change();
        respondToAll();
        await settle();

        expect(checkRequests()).toHaveLength(3);
      });
    });
  });

  describe('telling pages about changes', () => {
    const changedResponse = { body: { data: { name: 'Changed' }, lastModified: NEW_LAST_MODIFIED } };
    let changes: CachedMetadataChange[];
    let unsubscribe: () => void;

    /** Another tab has the same store, but nothing it does goes through this module */
    async function replaceInOtherTab() {
      const [recordKey] = await store.keys();
      const item = await store.getItem<{ age: number }>(recordKey);
      await store.setItem(recordKey, { ...item, data: { name: 'From other tab' }, age: Date.now() });
    }

    beforeEach(() => {
      changes = [];
      unsubscribe = onCachedMetadataChanged((change) => changes.push(change));
    });

    afterEach(() => unsubscribe());

    it('reports a change once the new version can be read', async () => {
      const describeCacheVersion = getDescribeCacheVersion(org);
      respondToCheck.mockResolvedValueOnce(changedResponse);

      await read();
      await settle();

      expect(changes).toEqual([{ orgUniqueId: org.uniqueId, metadata }]);
      expect((await read()).data).toEqual({ name: 'Changed' });
      // Pages that are not open load again the next time they are
      expect(getDescribeCacheVersion(org)).not.toBe(describeCacheVersion);
    });

    it('does not report a response that only has a new Last-Modified', async () => {
      respondToCheck.mockResolvedValueOnce({ body: { data: { name: 'Account' }, lastModified: NEW_LAST_MODIFIED } });

      await read();
      await settle();
      await recheckCachedMetadata(org, metadata);

      expect((await getStoredItem())?.lastModified).toBe(NEW_LAST_MODIFIED);
      expect(changes).toEqual([]);
    });

    it('is not fooled by a page that modified the data it was served', async () => {
      respondToCheck.mockResolvedValueOnce({ body: { data: { name: 'Account' }, lastModified: LAST_MODIFIED } });

      const { data } = await read();
      data.name = 'Modified by the page';
      await settle();

      expect(changes).toEqual([]);
    });

    it('checks what a page already shows without reading it again', async () => {
      respondToCheck.mockResolvedValueOnce(changedResponse);

      await recheckCachedMetadata(org, metadata);

      expect(changes).toHaveLength(1);
    });

    it.each([
      ['was replaced by another tab', () => replaceInOtherTab()],
      ['expired', async () => advanceTime(THREE_DAYS_MS)],
    ])('reports once that an entry %s', async (_, change) => {
      await change();

      await recheckCachedMetadata(org, metadata);
      await recheckCachedMetadata(org, metadata);

      expect(changes).toEqual([{ orgUniqueId: org.uniqueId, metadata }]);
    });

    it('does not report an entry that this tab invalidated', async () => {
      await removeCacheItemsForOrg(org, () => true);

      await recheckCachedMetadata(org, metadata);

      expect(changes).toEqual([]);
    });

    it('reports an entry removed by clearing the org, pages do not load it again by themselves', async () => {
      await read();
      await settle();
      await clearCacheForOrg(org);

      await recheckCachedMetadata(org, metadata);

      expect(changes).toEqual([{ orgUniqueId: org.uniqueId, metadata }]);
    });

    it('reports a version from another tab that was read again before the page was checked', async () => {
      await read();
      await settle();
      changes = [];
      advanceTime(1_000);
      await replaceInOtherTab();

      await read();
      await settle();

      expect(changes).toEqual([{ orgUniqueId: org.uniqueId, metadata }]);
    });
  });

  describe('when the user returns to Jetstream', () => {
    const returnToTab = () => window.dispatchEvent(new Event('focus'));

    it('checks again without waiting for a minute to pass', async () => {
      await read();
      await settle();
      expect(checkRequests()).toHaveLength(1);

      advanceTime(5_000);
      returnToTab();
      await recheckCachedMetadata(org, metadata);
      expect(checkRequests()).toHaveLength(2);

      // Switching back and forth quickly
      advanceTime(1_000);
      returnToTab();
      await recheckCachedMetadata(org, metadata);
      expect(checkRequests()).toHaveLength(2);
    });

    it('calls listeners until they are removed', () => {
      const listener = vi.fn();
      const unsubscribe = onUserReturned(listener);

      returnToTab();
      expect(listener).toHaveBeenCalledTimes(1);

      unsubscribe();
      returnToTab();
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  describe('queries', () => {
    const soql = 'SELECT Id FROM PermissionSet';
    let changes: CachedMetadataChange[];
    let unsubscribe: () => void;

    /** The locator is different every time, like it is in Salesforce */
    function respondWithRecords(ids: string[]) {
      let queryCount = 0;
      adapter.mockReset();
      adapter.mockImplementation(async (config) => {
        const isFirstPage = config.url === '/api/query';
        const queryResults = isFirstPage
          ? { records: ids.map((Id) => ({ Id })), totalSize: ids.length + 1, done: false, nextRecordsUrl: `/query/${++queryCount}-2000` }
          : { records: [{ Id: 'last' }], totalSize: ids.length + 1, done: true };
        return { config, data: { data: { queryResults } }, status: 200, statusText: '', headers: {} };
      });
    }

    const readIds = async () => {
      const { data } = await queryAllWithCacheAndRevalidate<{ Id: string }>(org, soql);
      await settle();
      return data.queryResults.records.map(({ Id }) => Id);
    };

    beforeEach(() => {
      changes = [];
      unsubscribe = onCachedMetadataChanged((change) => changes.push(change));
    });

    afterEach(() => unsubscribe());

    it('runs the query again and reports a different result', async () => {
      respondWithRecords(['1']);
      expect(await readIds()).toEqual(['1', 'last']);

      respondWithRecords(['1', '2']);
      expect(await readIds()).toEqual(['1', 'last']);

      expect(changes).toEqual([{ orgUniqueId: org.uniqueId, metadata: { type: 'query', soql, isTooling: false } }]);
      expect(await readIds()).toEqual(['1', '2', 'last']);
    });

    it('reports a change that is only on a later page', async () => {
      let lastId = 'last';
      adapter.mockReset();
      adapter.mockImplementation(async (config) => {
        const queryResults =
          config.url === '/api/query'
            ? { records: [{ Id: '1' }], totalSize: 2, done: false, nextRecordsUrl: '/query/1-2000' }
            : { records: [{ Id: lastId }], totalSize: 2, done: true };
        return { config, data: { data: { queryResults } }, status: 200, statusText: '', headers: {} };
      });
      await readIds();

      lastId = 'changed';
      await readIds();

      expect(changes).toHaveLength(1);
      // The pages were cached together, so reading them does not depend on a locator that can have expired
      adapter.mockReset();
      adapter.mockRejectedValue(new Error('INVALID_QUERY_LOCATOR'));
      expect(await readIds()).toEqual(['1', 'changed']);
    });

    it('does not report the same result with another locator', async () => {
      respondWithRecords(['1']);
      await readIds();
      await readIds();

      expect(adapter.mock.calls.filter(([{ url }]) => url === '/api/query')).toHaveLength(2);
      expect(changes).toEqual([]);
    });
  });

  describe('when the entry changes while a check is running', () => {
    const changedResponse = { body: { data: { name: 'From check' }, lastModified: NEW_LAST_MODIFIED } };

    it('does not bring back an entry that was removed', async () => {
      const respond = createDeferredResponse();
      await read();
      await settle();

      await clearCacheForOrg(org);
      respond(changedResponse);
      await settle();

      expect(await getStoredItem()).toBeNull();
    });

    it.each([
      ['a changed response', changedResponse],
      ['a not found response', { status: 404, body: { error: true, message: NOT_FOUND_MESSAGE } }],
    ])('does not apply %s to an entry that was refreshed', async (_, response) => {
      const respond = createDeferredResponse();
      await read();
      await settle();

      await read(true);
      const refreshedItem = await getStoredItem();
      respond(response);
      await settle();

      expect(await getStoredItem()).toEqual(refreshedItem);
    });

    it('does not write to the store of either user after a user switch', async () => {
      const respond = createDeferredResponse();
      await read();
      await settle();
      const itemOfFirstUser = await getStoredItem();

      const otherStore = createInMemoryStore();
      setLocalStore(otherStore);
      respond(changedResponse);
      await settle();

      expect(await otherStore.keys()).toEqual([]);
      setLocalStore(store);
      expect(await getStoredItem()).toEqual(itemOfFirstUser);
    });
  });

  describe('errors', () => {
    it.each([
      ['the error code', { status: 404, body: { error: true, message: 'Localized message', data: { code: 'NOT_FOUND' } } }],
      ['the message', { status: 400, body: { error: true, message: NOT_FOUND_MESSAGE } }],
      [
        'a deferred response',
        {
          status: 200,
          headers: { [HTTP.HEADERS.X_DEFERRED_RESPONSE]: '1' },
          body: { error: true, message: NOT_FOUND_MESSAGE, data: { code: 'NOT_FOUND' } },
        },
      ],
    ])('removes the entry when Salesforce reports that the object does not exist, identified by %s', async (_, response) => {
      respondToCheck.mockResolvedValueOnce(response);

      await read();
      await settle();

      expect(await getStoredItem()).toBeNull();
    });

    it.each<[string, ServerResponse]>([
      ['a missing org', { status: 404, body: { error: true, message: 'An org with the provided id does not exist' } }],
      [
        'an org connection error',
        {
          status: 401,
          headers: { [HTTP.HEADERS.X_SFDC_ORG_CONNECTION_ERROR]: 'expired access/refresh token' },
          body: { error: true, message: 'expired access/refresh token' },
        },
      ],
      [
        'a signed out user',
        {
          status: 401,
          headers: { [HTTP.HEADERS.X_LOGOUT]: '1', [HTTP.HEADERS.X_LOGOUT_URL]: '#signed-out' },
          body: { error: true, message: 'Unauthorized' },
        },
      ],
      [
        'a signed out user in a deferred response',
        {
          status: 200,
          headers: { [HTTP.HEADERS.X_DEFERRED_RESPONSE]: '1' },
          body: { error: true, message: 'Unauthorized', logout: true, logoutUrl: '#signed-out', orgConnectionError: 'expired' },
        },
      ],
      ['a gateway error page', { status: 503, body: '<html></html>' }],
    ])('ignores %s', async (_, response) => {
      const middleware = vi.fn();
      errorMiddleware.push(middleware);
      const urlBefore = window.location.href;
      const before = await getStoredItem();
      respondToCheck.mockResolvedValueOnce(response);

      expect((await read()).data).toEqual({ name: 'Account' });
      await settle();

      expect(checkRequests()).toHaveLength(1);
      expect(middleware).not.toHaveBeenCalled();
      expect(window.location.href).toBe(urlBefore);
      expect(await getStoredItem()).toEqual(before);
    });

    it('ignores a request that never reached the server', async () => {
      respondToCheck.mockRejectedValueOnce(new AxiosError('Network Error', AxiosError.ERR_NETWORK));

      await read();
      await settle();

      expect((await getStoredItem())?.data).toEqual({ name: 'Account' });
    });
  });

  it.each([
    ['a successful check', 200],
    ['a failed check', 400],
  ])('reports org activity from %s, since the server reset the inactivity clock', async (_, status) => {
    const activeOrgs: string[] = [];
    const unsubscribe = onOrgActivity(({ uniqueId }) => activeOrgs.push(uniqueId));
    respondToCheck.mockResolvedValueOnce({
      status,
      headers: { [HTTP.HEADERS.X_SFDC_ORG_ACTIVITY]: org.uniqueId },
      body: { data: {}, notModified: true },
    });

    await read();
    await settle();
    unsubscribe();

    expect(activeOrgs).toEqual([org.uniqueId]);
  });
});
