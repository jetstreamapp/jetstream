import { describe, expect, it } from 'vitest';
import { RequestRouter } from '../request-router';

/** Uses the registered method and path as the handler, so a match shows which route was picked */
function buildRouter() {
  return new RequestRouter<string>()
    .get('/api/orgs', 'GET orgs')
    .patch('/api/orgs/:uniqueId', 'PATCH org')
    .put('/api/orgs/:uniqueId/move', 'PUT org move')
    .put('/api/orgs/groups/:id', 'PUT group')
    .delete('/api/orgs/groups/:id/with-orgs', 'DELETE group with orgs')
    .get('/api/data-sync/v2/pull', 'GET pull')
    .post('/api/record/upload', 'POST upload')
    .post('/api/record/:operation/:sobject', 'POST record operation')
    .get('/api/bulk/:jobId', 'GET job')
    .post('/api/bulk/:jobId', 'POST job')
    .post('/api/bulk/zip/:jobId', 'POST zip')
    .get('/api/bulk/download-all/:jobId', 'GET download all')
    .get('/api/bulk/:jobId/:batchId', 'GET batch');
}

describe('RequestRouter', () => {
  it.each([
    ['GET', '/api/orgs', 'GET orgs', {}],
    ['GET', '/api/data-sync/v2/pull', 'GET pull', {}],
    ['PATCH', '/api/orgs/00D1-0051', 'PATCH org', { uniqueId: '00D1-0051' }],
    ['PUT', '/api/orgs/00D1-0051/move', 'PUT org move', { uniqueId: '00D1-0051' }],
    ['DELETE', '/api/orgs/groups/1/with-orgs', 'DELETE group with orgs', { id: '1' }],
    ['POST', '/api/record/upsert/Account', 'POST record operation', { operation: 'upsert', sobject: 'Account' }],
    ['GET', '/api/bulk/750/751', 'GET batch', { jobId: '750', batchId: '751' }],
  ] as const)('matches %s %s', (method, path, handler, params) => {
    expect(buildRouter().match(method, path)).toMatchObject({ method, handler, params });
  });

  it('returns the matched route and its params', () => {
    expect(buildRouter().match('PATCH', '/api/orgs/1')).toEqual({
      method: 'PATCH',
      path: '/api/orgs/:uniqueId',
      handler: 'PATCH org',
      params: { uniqueId: '1' },
    });
  });

  describe('method', () => {
    it('picks the route for the request method', () => {
      expect(buildRouter().match('GET', '/api/bulk/750')?.handler).toBe('GET job');
      expect(buildRouter().match('POST', '/api/bulk/750')?.handler).toBe('POST job');
    });

    it.each(['POST', 'HEAD', 'OPTIONS'] as const)('does not match %s to a GET route', (method) => {
      expect(buildRouter().match(method, '/api/orgs')).toBeNull();
    });

    it('matches every method for a route registered with all()', () => {
      const router = new RequestRouter<string>().all('/api/any', 'any');
      expect(router.match('GET', '/api/any')).toMatchObject({ method: 'ALL', handler: 'any' });
      expect(router.match('DELETE', '/api/any')).toMatchObject({ method: 'ALL', handler: 'any' });
    });
  });

  describe('registration order', () => {
    it('uses a static route registered ahead of a param route that also matches', () => {
      expect(buildRouter().match('GET', '/api/bulk/download-all/750')).toMatchObject({
        handler: 'GET download all',
        params: { jobId: '750' },
      });
    });

    it('does not prefer the more specific route when it is registered later', () => {
      const router = new RequestRouter<string>().get('/api/bulk/:jobId', 'param').get('/api/bulk/zip', 'static');
      expect(router.match('GET', '/api/bulk/zip')?.handler).toBe('param');
    });

    it('considers all() routes in order with the rest', () => {
      const router = new RequestRouter<string>().all('/api/me', 'all').get('/api/me', 'get');
      expect(router.match('GET', '/api/me')?.handler).toBe('all');
    });
  });

  describe('params', () => {
    it('does not URL-decode values', () => {
      expect(buildRouter().match('GET', '/api/bulk/a%2Fb%20c')?.params).toEqual({ jobId: 'a%2Fb%20c' });
    });

    it('keeps the casing and punctuation of values', () => {
      expect(buildRouter().match('GET', '/api/bulk/Ab_c.d-e:f')?.params).toEqual({ jobId: 'Ab_c.d-e:f' });
    });

    it('does not match an empty value', () => {
      expect(buildRouter().match('POST', '/api/bulk/')).toBeNull();
      expect(buildRouter().match('PUT', '/api/orgs//move')).toBeNull();
    });
  });

  describe('path', () => {
    it('is case-insensitive', () => {
      expect(buildRouter().match('GET', '/API/Bulk/AbC')).toMatchObject({ handler: 'GET job', params: { jobId: 'AbC' } });
    });

    it.each(['/', '?', '#'])('ignores one trailing "%s"', (delimiter) => {
      expect(buildRouter().match('GET', `/api/orgs${delimiter}`)?.handler).toBe('GET orgs');
      expect(buildRouter().match('GET', `/api/bulk/750${delimiter}`)?.params).toEqual({ jobId: '750' });
    });

    it.each([
      '',
      '/',
      'api/orgs',
      '//api/orgs',
      '/prefix/api/orgs',
      '/api/orgs//',
      '/api/orgs?limit=1',
      '/api/orgs-archive',
      '/api/orgs\n',
      '/api/bulk/750/751/752',
    ])('does not match "%s"', (path) => {
      expect(buildRouter().match('GET', path)).toBeNull();
    });
  });

  it.each(['', 'api/orgs', '/', '/api/orgs/', '*', '/api/*', '/api/(.*)', '/api/:id?', '/api/:id(\\d+)', '/api/file.:ext', '/api/{x}'])(
    'throws when registering the unsupported path "%s"',
    (path) => {
      expect(() => new RequestRouter<string>().get(path, 'handler')).toThrow(TypeError);
    },
  );
});
