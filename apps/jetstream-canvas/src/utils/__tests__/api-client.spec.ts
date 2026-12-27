import { getApiRequestFactoryFn } from '@jetstream/salesforce-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCanvasResponse, fetchFn } from '../api-client';

describe('buildCanvasResponse', () => {
  it('exposes the Bulk Query 2.0 locator from a header string so pagination can continue', async () => {
    const response = buildCanvasResponse({
      status: 200,
      statusText: 'OK',
      payload: 'Id,Name\n001,Acme',
      responseHeaders: 'content-type: text/csv\r\nSforce-Locator: MTAwMDA\r\nSforce-NumberOfRecords: 20000\r\n',
    });
    expect(response.headers.get('Sforce-Locator')).toBe('MTAwMDA');
    expect(response.headers.get('sforce-numberofrecords')).toBe('20000');
    expect(await response.text()).toBe('Id,Name\n001,Acme');
  });

  it('accepts response headers supplied as an object', () => {
    const response = buildCanvasResponse({ status: 200, statusText: 'OK', payload: '', responseHeaders: { 'Sforce-Locator': 'abc' } });
    expect(response.headers.get('Sforce-Locator')).toBe('abc');
  });

  it('appends individual header values and ignores an array in place of a header map', () => {
    const base = { status: 200, statusText: 'OK', payload: '' };
    expect(buildCanvasResponse({ ...base, responseHeaders: { Vary: ['Accept', 'Origin'] } }).headers.get('vary')).toBe('Accept, Origin');
    expect(buildCanvasResponse({ ...base, responseHeaders: ['invalid'] }).headers.has('0')).toBe(false);
  });

  it('keeps header values that contain colons intact', () => {
    const response = buildCanvasResponse({
      status: 200,
      statusText: 'OK',
      payload: '',
      responseHeaders: 'Location: https://a.example/x?y=1',
    });
    expect(response.headers.get('Location')).toBe('https://a.example/x?y=1');
  });

  it('still builds a response when the proxy sends no headers or malformed ones', () => {
    expect(buildCanvasResponse({ status: 200, statusText: 'OK', payload: 'x' }).headers.get('Sforce-Locator')).toBeNull();
    const response = buildCanvasResponse({ status: 200, statusText: 'OK', payload: 'x', responseHeaders: 'bad header: v\nok: 1\n: nope' });
    expect(response.headers.get('ok')).toBe('1');
  });

  it.each([204, 205, 304])('builds a %i response without throwing even though the SDK supplies an empty payload', async (status) => {
    const response = buildCanvasResponse({ status, statusText: 'No Content', payload: '' });
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('');
  });

  it('serialises object payloads to JSON', async () => {
    const response = buildCanvasResponse({ status: 200, statusText: 'OK', payload: { id: '001' } });
    expect(await response.json()).toEqual({ id: '001' });
  });
});

describe('fetchFn', () => {
  type AjaxSettings = {
    headers: Record<string, string>;
    success: (response: unknown) => void;
    failure: (responseText: string, xhr: { status: number }) => void;
  };

  function stubCanvasAjax(onAjax: (settings: AjaxSettings) => void) {
    vi.stubGlobal('sr', { client: {} });
    vi.stubGlobal('Sfdc', { canvas: { client: { ajax: (_url: string, settings: AjaxSettings) => onAjax(settings) } } });
    window.Sfdc = (globalThis as unknown as { Sfdc: Window['Sfdc'] }).Sfdc;
    (window as unknown as { sr: unknown }).sr = { client: {} };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves a 204 so the caller is not left waiting on an operation that already finished', async () => {
    stubCanvasAjax(({ success }) => success({ status: 204, statusText: 'No Content', payload: '' }));
    const response = await fetchFn('https://example.my.salesforce.com/x', { method: 'DELETE', headers: {} });
    expect(response.status).toBe(204);
  });

  it('rejects instead of hanging when the response cannot be built', async () => {
    // 99 is outside the status range accepted by the Response constructor
    stubCanvasAjax(({ success }) => success({ status: 99, statusText: 'Bad', payload: '' }));
    await expect(fetchFn('https://example.my.salesforce.com/x', { method: 'GET', headers: {} })).rejects.toThrow();
  });

  it('rejects on a failed request', async () => {
    stubCanvasAjax(({ failure }) => failure('boom', { status: 500 }));
    await expect(fetchFn('https://example.my.salesforce.com/x', { method: 'GET', headers: {} })).rejects.toThrow(
      'Canvas AJAX failed: 500 boom',
    );
  });

  it.each([
    ['stream', () => new ReadableStream()],
    ['buffer', () => new ArrayBuffer(8)],
  ])('rejects a %s body with a clear reason instead of handing it to the SDK', async (_description, createBody) => {
    const onAjax = vi.fn();
    stubCanvasAjax(onAjax);
    await expect(
      fetchFn('https://example.my.salesforce.com/x', { method: 'POST', headers: {}, body: createBody() as unknown as BodyInit }),
    ).rejects.toThrow('File uploads are not supported');
    expect(onAjax).not.toHaveBeenCalled();
  });

  it('sends the access token only in the Authorization header', async () => {
    let sentHeaders: Record<string, string> = {};
    stubCanvasAjax(({ headers, success }) => {
      sentHeaders = headers;
      success({ status: 200, statusText: 'OK', payload: '{}' });
    });
    // Goes through the shared adapter so this also covers the header names it really uses
    await getApiRequestFactoryFn(fetchFn)()({
      url: '/services/async/60.0/job',
      method: 'POST',
      body: '<jobInfo />',
      headers: { 'Content-Type': 'text/csv', Accept: 'application/xml' },
      sessionInfo: {
        accessToken: 'canvas-token',
        instanceUrl: 'https://example.my.salesforce.com',
        apiVersion: '60.0',
        userId: 'unknown',
        organizationId: 'unknown',
      },
    });
    expect(sentHeaders).toMatchObject({ Authorization: 'Bearer canvas-token', 'Content-Type': 'text/csv', Accept: 'application/xml' });
    expect(Object.entries(sentHeaders).filter(([, value]) => value.includes('canvas-token'))).toEqual([
      ['Authorization', 'Bearer canvas-token'],
    ]);
  });
});
