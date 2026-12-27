export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

interface Route<Handler> {
  method: Method | 'ALL';
  path: string;
  handler: Handler;
  regexp: RegExp;
  paramNames: string[];
}

export interface RouteMatch<Handler> {
  method: Method | 'ALL';
  /** Pattern the route was registered with, e.g. `/api/orgs/:uniqueId` */
  path: string;
  handler: Handler;
  /** Raw values from the request path, they are NOT URL-decoded */
  params: Record<string, string>;
}

const STATIC_SEGMENT = /^[\w-]+$/;
const PARAM_SEGMENT = /^:(\w+)$/;

/**
 * Matches a request method and path to a registered handler, for apps that handle Jetstream API requests in-process
 * instead of sending them to the server.
 *
 * - The first registered route that matches wins, so register `/api/bulk/zip/:jobId` ahead of `/api/bulk/:jobId/:batchId`
 * - Paths are made of static segments and `:param` segments, anything else throws when the route is registered
 * - Static segments are case-insensitive and one trailing `/`, `#` or `?` is ignored
 * - The path must not include a query string
 */
export class RequestRouter<Handler> {
  private readonly routes: Route<Handler>[] = [];

  /** Matches any method */
  all(path: string, handler: Handler) {
    return this.addRoute('ALL', path, handler);
  }

  get(path: string, handler: Handler) {
    return this.addRoute('GET', path, handler);
  }

  post(path: string, handler: Handler) {
    return this.addRoute('POST', path, handler);
  }

  put(path: string, handler: Handler) {
    return this.addRoute('PUT', path, handler);
  }

  patch(path: string, handler: Handler) {
    return this.addRoute('PATCH', path, handler);
  }

  delete(path: string, handler: Handler) {
    return this.addRoute('DELETE', path, handler);
  }

  match(method: Method, path: string): RouteMatch<Handler> | null {
    for (const route of this.routes) {
      if (route.method !== method && route.method !== 'ALL') {
        continue;
      }
      const result = route.regexp.exec(path);
      if (result) {
        return {
          method: route.method,
          path: route.path,
          handler: route.handler,
          params: Object.fromEntries(route.paramNames.map((name, i) => [name, result[i + 1]])),
        };
      }
    }
    return null;
  }

  private addRoute(method: Method | 'ALL', path: string, handler: Handler) {
    const paramNames: string[] = [];
    const [beforeFirstSlash, ...segments] = path.split('/');

    if (beforeFirstSlash !== '' || segments.length === 0) {
      throw new TypeError(`Route path must start with "/": ${path}`);
    }

    const pattern = segments
      .map((segment) => {
        const paramName = PARAM_SEGMENT.exec(segment)?.[1];
        if (paramName) {
          paramNames.push(paramName);
          // Cannot match a delimiter, so there is only one way to split a path into segments and no backtracking
          return '/([^/#?]+)';
        }
        if (!STATIC_SEGMENT.test(segment)) {
          throw new TypeError(`Unsupported segment "${segment}" in route path: ${path}`);
        }
        return `/${segment}`;
      })
      .join('');

    this.routes.push({ method, path, handler, regexp: new RegExp(`^${pattern}[/#?]?$`, 'i'), paramNames });
    return this;
  }
}
