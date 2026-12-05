import type { DescribeGlobalSObjectResult, DescribeSObjectResult, Field } from '@jetstream/types';
import type { CollectionResult, OrgClient, OrgInfo, RecordError, SfRecord } from '../types';

interface FakeFieldInput {
  name: string;
  type?: string;
  referenceTo?: string[];
  nillable?: boolean;
  createable?: boolean;
  updateable?: boolean;
  nameField?: boolean;
  filterable?: boolean;
  externalId?: boolean;
}

export function fakeField(input: FakeFieldInput): Field {
  return {
    name: input.name,
    label: input.name,
    type: input.type ?? 'string',
    referenceTo: input.referenceTo ?? [],
    nillable: input.nillable ?? true,
    createable: input.createable ?? true,
    updateable: input.updateable ?? true,
    nameField: input.nameField ?? false,
    filterable: input.filterable ?? true,
    externalId: input.externalId ?? false,
    defaultedOnCreate: false,
    length: 255,
  } as unknown as Field;
}

export function fakeDescribe(
  name: string,
  keyPrefix: string,
  fields: FakeFieldInput[],
  extra: Partial<DescribeSObjectResult> = {},
): DescribeSObjectResult {
  return {
    name,
    label: name,
    keyPrefix,
    createable: true,
    updateable: true,
    queryable: true,
    childRelationships: [],
    recordTypeInfos: [],
    fields: [
      fakeField({ name: 'Id', type: 'id', createable: false, updateable: false, nillable: false }),
      fakeField({ name: 'CreatedDate', type: 'datetime', createable: false, updateable: false }),
      fakeField({ name: 'CreatedById', type: 'reference', referenceTo: ['User'], createable: false, updateable: false }),
      fakeField({ name: 'LastModifiedDate', type: 'datetime', createable: false, updateable: false }),
      fakeField({ name: 'LastModifiedById', type: 'reference', referenceTo: ['User'], createable: false, updateable: false }),
      ...fields.map(fakeField),
    ],
    ...extra,
  } as unknown as DescribeSObjectResult;
}

type Predicate = (record: SfRecord) => boolean;

function parseLiteral(text: string): unknown {
  const value = text.trim();
  if (value.startsWith("'")) {
    return value.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  }
  if (value === 'true' || value === 'false') {
    return value === 'true';
  }
  if (value === 'null') {
    return null;
  }
  return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
}

/** Splits on a keyword that is outside quotes and parentheses */
function splitTopLevel(text: string, keyword: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') {
        i++;
      } else if (char === "'") {
        quoted = false;
      }
    } else if (char === "'") {
      quoted = true;
    } else if (char === '(') {
      depth++;
    } else if (char === ')') {
      depth--;
    } else if (depth === 0 && text.slice(i, i + keyword.length).toUpperCase() === keyword) {
      parts.push(text.slice(start, i));
      start = i + keyword.length;
      i = start - 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

export class FakeNetworkError extends Error {}

/**
 * A small in-memory stand-in for a Salesforce org. It understands the query shapes the engine sends, generates Ids,
 * stamps audit fields and can be told to reject rows or lose responses.
 */
export class FakeOrg implements OrgClient {
  data = new Map<string, Map<string, SfRecord>>();
  describes = new Map<string, DescribeSObjectResult>();
  calls: { op: string; sobject: string; count: number }[] = [];
  queries: string[] = [];
  pageSize = 2000;
  private sequence = 0;
  /** Return an error to reject a row */
  validate: (op: 'insert' | 'update', sobject: string, record: SfRecord) => RecordError | null = () => null;
  /** Called before a write is stored. Throw to simulate a request that never arrived. */
  beforeWrite: (op: string, sobject: string, records: SfRecord[]) => void = () => undefined;
  /** Called after a write is stored and before its results are returned. Throw to simulate a lost response. */
  afterWrite: (op: string, sobject: string, callNumber: number) => void = () => undefined;
  private writeCalls = 0;

  constructor(
    public orgInfo: OrgInfo,
    describes: DescribeSObjectResult[],
  ) {
    describes.forEach((describe) => {
      this.describes.set(describe.name, describe);
      this.data.set(describe.name, new Map());
    });
  }

  table(sobject: string) {
    const table = this.data.get(sobject);
    if (!table) {
      throw Object.assign(new Error(`sObject type '${sobject}' is not supported`), { status: 400, errorCode: 'INVALID_TYPE' });
    }
    return table;
  }

  rows(sobject: string): SfRecord[] {
    return Array.from(this.table(sobject).values());
  }

  /** Adds records directly, as test setup. Returns their Ids. */
  seed(sobject: string, records: SfRecord[]): string[] {
    return records.map((record) => {
      const Id = record.Id ?? this.nextId(sobject);
      this.table(sobject).set(Id, this.stamp({ ...record, Id }, true));
      return Id;
    });
  }

  private nextId(sobject: string) {
    const prefix = this.describes.get(sobject)?.keyPrefix ?? 'zzz';
    return `${prefix}${this.orgInfo.orgId.slice(3, 6)}${String(++this.sequence).padStart(9, '0')}AAA`;
  }

  private stamp(record: SfRecord, isNew: boolean) {
    const now = new Date().toISOString();
    if (isNew) {
      record.CreatedDate = record.CreatedDate ?? now;
      record.CreatedById = record.CreatedById ?? this.orgInfo.userId;
    }
    record.LastModifiedDate = now;
    record.LastModifiedById = this.orgInfo.userId;
    return record;
  }

  async info() {
    return this.orgInfo;
  }

  async describeGlobal() {
    return Array.from(this.describes.values()).map(({ name, keyPrefix }) => ({ name, keyPrefix }) as DescribeGlobalSObjectResult);
  }

  async describe(sobject: string) {
    const describe = this.describes.get(sobject);
    if (!describe) {
      throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    }
    return describe;
  }

  async limits() {
    return {};
  }

  private buildPredicate(where: string): Predicate {
    const orParts = splitTopLevel(where, ' OR ');
    if (orParts.length > 1) {
      const predicates = orParts.map((part) => this.buildPredicate(part));
      return (record) => predicates.some((predicate) => predicate(record));
    }
    const andParts = splitTopLevel(where, ' AND ');
    if (andParts.length > 1) {
      const predicates = andParts.map((part) => this.buildPredicate(part));
      return (record) => predicates.every((predicate) => predicate(record));
    }
    const term = where.trim();
    if (term.startsWith('(') && term.endsWith(')')) {
      return this.buildPredicate(term.slice(1, -1));
    }
    const inMatch = /^(\w+)\s+IN\s+\(([\s\S]*)\)$/i.exec(term);
    if (inMatch) {
      const [, field, list] = inMatch;
      let values: Set<unknown>;
      if (/^\s*SELECT/i.test(list)) {
        values = new Set(this.select(list).map(({ Id }) => Id));
      } else {
        values = new Set(splitTopLevel(list, ',').map((item) => parseLiteral(item)));
      }
      const lowered = new Set(Array.from(values).map((value) => (typeof value === 'string' ? value.toLowerCase() : value)));
      return (record) => lowered.has(typeof record[field] === 'string' ? record[field].toLowerCase() : record[field]);
    }
    const comparison = /^(\w+)\s*(>=|<=|!=|=|>|<|LIKE)\s*([\s\S]+)$/i.exec(term);
    if (!comparison) {
      throw Object.assign(new Error(`unexpected token in: ${term}`), { status: 400, errorCode: 'MALFORMED_QUERY' });
    }
    const [, field, operator, rawValue] = comparison;
    const value = parseLiteral(rawValue);
    return (record) => {
      const actual = record[field] ?? null;
      switch (operator.toUpperCase()) {
        case '=':
          return typeof actual === 'string' && typeof value === 'string' ? actual.toLowerCase() === value.toLowerCase() : actual === value;
        case '!=':
          return actual !== value;
        case 'LIKE':
          return typeof actual === 'string' && actual.toLowerCase().startsWith(String(value).replace(/%$/, '').toLowerCase());
        case '>=':
          return actual !== null && String(actual) >= String(value);
        case '<=':
          return actual !== null && String(actual) <= String(value);
        case '>':
          return actual !== null && String(actual) > String(value);
        default:
          return actual !== null && String(actual) < String(value);
      }
    };
  }

  private select(soql: string): SfRecord[] {
    const match =
      /^\s*SELECT\s+([\s\S]+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+([\s\S]+?))?(?:\s+ORDER BY\s+(\w+)(\s+DESC)?)?(?:\s+LIMIT\s+(\d+))?\s*$/i.exec(
        soql,
      );
    if (!match) {
      throw Object.assign(new Error(`cannot parse: ${soql}`), { status: 400, errorCode: 'MALFORMED_QUERY' });
    }
    const [, fieldList, sobject, where, orderBy, descending, limit] = match;
    const describe = this.describes.get(sobject);
    const fields = fieldList.split(',').map((field) => field.trim());
    if (fields[0] !== 'COUNT()') {
      fields.forEach((field) => {
        if (!describe?.fields.some(({ name }) => name === field)) {
          throw Object.assign(new Error(`No such column '${field}' on entity '${sobject}'`), { status: 400, errorCode: 'INVALID_FIELD' });
        }
      });
    }
    let records = this.rows(sobject);
    if (where) {
      records = records.filter(this.buildPredicate(where));
    }
    if (orderBy) {
      records = [...records].sort(
        (recordA, recordB) => String(recordA[orderBy]).localeCompare(String(recordB[orderBy])) * (descending ? -1 : 1),
      );
    }
    if (limit) {
      records = records.slice(0, Number(limit));
    }
    if (fields[0] === 'COUNT()') {
      return records;
    }
    return records.map((record) => Object.fromEntries(fields.map((field) => [field, record[field] ?? null])));
  }

  async count(soql: string) {
    return this.select(soql).length;
  }

  async queryPages(soql: string, onPage: (records: SfRecord[]) => Promise<void>) {
    this.queries.push(soql);
    const records = this.select(soql);
    if (!records.length) {
      await onPage([]);
    }
    for (let i = 0; i < records.length; i += this.pageSize) {
      await onPage(records.slice(i, i + this.pageSize).map((record) => ({ ...record })));
    }
  }

  async collections(op: 'insert' | 'update' | 'delete', sobject: string, records: SfRecord[]): Promise<CollectionResult[]> {
    if (records.length > 200) {
      throw Object.assign(new Error('Too many records'), { status: 400, errorCode: 'LIMIT_EXCEEDED' });
    }
    const table = this.table(sobject);
    this.beforeWrite(op, sobject, records);
    this.calls.push({ op, sobject, count: records.length });
    const results = records.map((record): CollectionResult => {
      const fail = (error: RecordError): CollectionResult => ({ id: null, success: false, errors: [error] });
      if (op === 'delete') {
        if (!table.has(record.Id)) {
          return fail({ code: 'ENTITY_IS_DELETED', message: 'entity is deleted' });
        }
        table.delete(record.Id);
        return { id: record.Id, success: true, errors: [] };
      }
      const error = this.validate(op, sobject, record);
      if (error) {
        return fail(error);
      }
      const describe = this.describes.get(sobject) as DescribeSObjectResult;
      for (const [fieldName, value] of Object.entries(record)) {
        const field = describe.fields.find(({ name }) => name === fieldName);
        if (fieldName === 'Id' || fieldName === 'attributes') {
          continue;
        }
        if (!field) {
          return fail({ code: 'INVALID_FIELD', message: `No such column '${fieldName}'`, fields: [fieldName] });
        }
        if (field.type === 'reference' && value && !(field.referenceTo ?? []).some((referenced) => this.data.get(referenced)?.has(value))) {
          return fail({ code: 'INVALID_CROSS_REFERENCE_KEY', message: `invalid cross reference id: ${value}`, fields: [fieldName] });
        }
      }
      if (op === 'insert') {
        const missing = describe.fields.find(
          ({ name, nillable, createable }) => createable && !nillable && (record[name] === undefined || record[name] === null),
        );
        if (missing) {
          return fail({
            code: 'REQUIRED_FIELD_MISSING',
            message: `Required fields are missing: [${missing.name}]`,
            fields: [missing.name],
          });
        }
        const Id = this.nextId(sobject);
        table.set(Id, this.stamp({ ...record, Id }, true));
        return { id: Id, success: true, errors: [] };
      }
      const existing = table.get(record.Id);
      if (!existing) {
        return fail({ code: 'ENTITY_IS_DELETED', message: 'entity is deleted' });
      }
      table.set(record.Id, this.stamp({ ...existing, ...record }, false));
      return { id: record.Id, success: true, errors: [] };
    });
    this.afterWrite(op, sobject, ++this.writeCalls);
    return results;
  }
}

export function fakeOrgInfo(orgId: string, overrides: Partial<OrgInfo> = {}): OrgInfo {
  return {
    orgId,
    userId: `005${orgId.slice(3, 6)}000000001AAA`,
    isSandbox: true,
    sandboxName: null,
    instanceUrl: `https://${orgId}.example.com`,
    label: orgId,
    ...overrides,
  };
}
