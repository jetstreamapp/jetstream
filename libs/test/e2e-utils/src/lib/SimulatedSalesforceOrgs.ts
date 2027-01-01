import type { FakeOrg } from '@jetstream/data-migration-engine/testing';
import { HTTP } from '@jetstream/shared/constants';
import type { SalesforceOrgEdition, SalesforceOrgUi } from '@jetstream/types';
import { parseQuery } from '@jetstreamapp/soql-parser-js';
import type { Page, Route } from '@playwright/test';

export interface SimulatedRequest {
  org: SimulatedOrg;
  method: string;
  /** Path of the Jetstream API */
  path: string;
  /** For `/api/query` */
  soql?: string;
  /** For `/api/request`: what is sent to Salesforce */
  salesforceRequest?: { method: string; url: string; body?: { records: Record<string, unknown>[] } };
}

interface HeldRequest {
  isMatch: (request: SimulatedRequest) => boolean;
  /** `before`: Salesforce never sees the request. `after`: it does what was asked, and only the answer is missing. */
  hold: 'before' | 'after';
  onHeld: () => void;
}

/** A connected org whose Salesforce side is an in-memory `FakeOrg` */
export class SimulatedOrg {
  readonly ui: SalesforceOrgUi;

  constructor(
    readonly salesforce: FakeOrg,
    { username, edition = 'Enterprise Edition' }: { username: string; edition?: SalesforceOrgEdition },
  ) {
    const { orgId, userId, instanceUrl, label, isSandbox } = salesforce.orgInfo;
    this.ui = {
      uniqueId: `${orgId}-${userId}`,
      label,
      filterText: `${username}${label}`,
      accessToken: '',
      instanceUrl,
      loginUrl: instanceUrl,
      userId,
      email: username,
      organizationId: orgId,
      username,
      displayName: label,
      orgName: 'Simulated orgs',
      orgOrganizationType: edition,
      orgInstanceName: 'SIM1',
      orgIsSandbox: isSandbox,
      lastActivityAt: new Date().toISOString(),
    };
  }
}

/**
 * Replaces the orgs of the signed-in user with simulated ones. Every Jetstream API request for one of them is answered
 * from memory, so nothing in these orgs exists in Salesforce and nothing can be written to a real org by accident. The
 * rest of the app (sign in, profile, feature flags) is the real server.
 */
export class SimulatedSalesforceOrgs {
  /** Requests for a simulated org that nothing here answers. A test should end with none. */
  readonly unanswered: string[] = [];
  private readonly orgsById: Map<string, SimulatedOrg>;
  private readonly held: HeldRequest[] = [];

  constructor(
    private readonly page: Page,
    private readonly orgs: SimulatedOrg[],
  ) {
    this.orgsById = new Map(orgs.map((org) => [org.ui.uniqueId, org]));
  }

  /** Has to be called before the app is opened */
  async install() {
    await this.page.route('**/api/**', (route) => this.handle(route));
  }

  /**
   * Leaves the next request that matches without an answer, as when the page is closed while it is under way. Resolves
   * once that request was made.
   */
  holdNext(hold: HeldRequest['hold'], isMatch: HeldRequest['isMatch']): Promise<void> {
    return new Promise((resolve) => this.held.push({ hold, isMatch, onHeld: resolve }));
  }

  private async handle(route: Route) {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/orgs' && request.method() === 'GET') {
      return route.fulfill({ json: { data: this.orgs.map(({ ui }) => ui) } });
    }
    if (path.startsWith('/api/data-sync/') && request.method() === 'POST') {
      // With history sync on, queries of the simulated orgs would end up in the account of the user
      return route.abort();
    }
    const org = this.orgsById.get(request.headers()[HTTP.HEADERS.X_SFDC_ID.toLowerCase()] ?? '');
    if (!org) {
      return route.fallback();
    }

    const body = path === '/api/query' || path.startsWith('/api/request') ? request.postDataJSON() : undefined;
    const simulatedRequest: SimulatedRequest = {
      org,
      method: request.method(),
      path,
      soql: path === '/api/query' ? body.query : undefined,
      salesforceRequest: path.startsWith('/api/request') ? body : undefined,
    };
    const heldIndex = this.held.findIndex(({ isMatch }) => isMatch(simulatedRequest));
    const [held] = heldIndex >= 0 ? this.held.splice(heldIndex, 1) : [];
    if (held?.hold === 'before') {
      return held.onHeld();
    }

    try {
      const data = await this.getAnswer(simulatedRequest);
      if (held) {
        return held.onHeld();
      }
      await route.fulfill({ json: { data } });
    } catch (ex) {
      const { message, errorCode } = ex as Error & { errorCode?: string };
      await route.fulfill({ status: 400, json: { error: true, success: false, message, data: { code: errorCode } } });
    }
  }

  private async getAnswer(request: SimulatedRequest): Promise<unknown> {
    const { org, method, path, soql, salesforceRequest } = request;
    const { salesforce } = org;
    if (path === '/api/orgs/health-check') {
      return undefined;
    }
    if (path === '/api/describe') {
      return { sobjects: Array.from(salesforce.describes.values(), ({ fields, childRelationships, ...sobject }) => sobject) };
    }
    if (path.startsWith('/api/describe/')) {
      return salesforce.describe(path.slice('/api/describe/'.length));
    }
    if (soql) {
      return this.query(salesforce, soql);
    }
    if (salesforceRequest) {
      const { pathname, searchParams } = new URL(salesforceRequest.url, 'https://simulated.example.com');
      if (pathname.endsWith('/limits')) {
        const limits = { DailyApiRequests: { Max: 100_000, Remaining: 90_000 }, DataStorageMB: { Max: 1000, Remaining: 900 } };
        return path === '/api/request-manual'
          ? { headers: JSON.stringify({ date: new Date().toUTCString() }), status: 200, statusText: 'OK', body: JSON.stringify(limits) }
          : limits;
      }
      if (pathname.endsWith('/composite/sobjects')) {
        return this.writeCollection(salesforce, salesforceRequest, searchParams.get('ids'));
      }
    }
    const description = `${method} ${path} ${salesforceRequest ? `${salesforceRequest.method} ${salesforceRequest.url}` : ''}`.trim();
    this.unanswered.push(description);
    throw new Error(`Not simulated: ${description}`);
  }

  private async query(salesforce: FakeOrg, soql: string) {
    const parsedQuery = parseQuery(soql);
    if (/^\s*SELECT\s+COUNT\(\)/i.test(soql)) {
      return { queryResults: { done: true, totalSize: await salesforce.count(soql), records: [] }, parsedQuery };
    }
    const records: Record<string, unknown>[] = [];
    await salesforce.queryPages(soql, async (page) => {
      records.push(...page);
    });
    const withAttributes = records.map((record) => ({
      attributes: { type: parsedQuery.sObject, url: `/services/data/v0.0/sobjects/${parsedQuery.sObject}/${record.Id}` },
      ...record,
    }));
    return { queryResults: { done: true, totalSize: records.length, records: withAttributes }, parsedQuery };
  }

  /** The composite collections API: up to 200 records in one request, each with its own result */
  private async writeCollection(
    salesforce: FakeOrg,
    { method, body }: NonNullable<SimulatedRequest['salesforceRequest']>,
    deletedIds: string | null,
  ) {
    const records = deletedIds ? deletedIds.split(',').map((Id) => ({ Id })) : (body?.records ?? []);
    const [first] = records as { Id?: string; attributes?: { type: string } }[];
    const sobject =
      first?.attributes?.type ??
      Array.from(salesforce.describes.values()).find(({ keyPrefix }) => keyPrefix && first?.Id?.startsWith(keyPrefix))?.name;
    if (!sobject) {
      throw new Error('The object of the records is not known');
    }
    const operation = method === 'DELETE' ? 'delete' : method === 'POST' ? 'insert' : 'update';
    const results = await salesforce.collections(
      operation,
      sobject,
      records.map(({ attributes, ...record }: Record<string, unknown>) => record),
    );
    return results.map(({ id, success, errors }) => ({
      id,
      success,
      errors: errors.map(({ code, message, fields }) => ({ statusCode: code, message, fields: fields ?? [] })),
    }));
  }
}
