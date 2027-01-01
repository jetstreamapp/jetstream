import type { ChildRelationship, DescribeGlobalSObjectResult, DescribeSObjectResult, Field } from '@jetstream/types';
import { parseCsv } from '../csv';
import { parseServerDate } from '../server-clock';
import type { BulkBatchRef, BulkBatchStatus, CollectionResult, OrgClient, OrgInfo, RecordError, SfRecord } from '../types';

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
  unique?: boolean;
  autoNumber?: boolean;
  defaultedOnCreate?: boolean;
  length?: number;
  /** Deleting the parent deletes this record too, as for a master-detail. Other lookups are emptied. */
  cascadeDelete?: boolean;
  picklistValues?: string[];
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
    unique: input.unique ?? false,
    autoNumber: input.autoNumber ?? false,
    defaultedOnCreate: input.defaultedOnCreate ?? false,
    length: input.length ?? 255,
    cascadeDelete: input.cascadeDelete ?? input.nillable === false,
    restrictedPicklist: !!input.picklistValues,
    picklistValues: (input.picklistValues ?? []).map((value) => ({ value, label: value, active: true, defaultValue: false })),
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
  /** What a child sub-select says about having returned every row */
  nestedDone = true;
  /** Rows changed by automation once a write has been stored */
  automation: (sobject: string, record: SfRecord) => void = () => undefined;
  jobs = new Map<string, { op: 'insert' | 'update' | 'delete'; sobject: string; closed: boolean; batches: string[] }>();
  private bulkResultsById = new Map<string, CollectionResult[]>();
  /** Called around a Bulk API submission, to lose the request or its receipt */
  beforeBulkSubmit: () => void = () => undefined;
  afterBulkSubmit: () => void = () => undefined;
  refuseBulk = false;
  /** How far the clock of the org is ahead of this device's */
  clockOffsetMs = 0;
  /** Whether the client can say what time it is in the org */
  hasServerTime = true;
  /** Records the running user has no access to: queries leave them out and writes are refused */
  isHidden: (sobject: string, record: SfRecord) => boolean = () => false;
  /** Whether the permissions of the running user, as far as they can be queried, show every record */
  canViewAllData = true;
  sharingModel = 'Private';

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
    const now = new Date(Date.now() + this.clockOffsetMs).toISOString();
    if (isNew) {
      record.CreatedDate = record.CreatedDate ?? now;
      record.CreatedById = record.CreatedById ?? this.orgInfo.userId;
    }
    // Only a new record can be given its audit fields; every later save replaces them
    record.LastModifiedDate = (isNew && record.LastModifiedDate) || now;
    record.SystemModstamp = now;
    record.LastModifiedById = (isNew && record.LastModifiedById) || this.orgInfo.userId;
    return record;
  }

  async info() {
    return this.orgInfo;
  }

  async serverTime() {
    return this.hasServerTime ? parseServerDate(new Date(Date.now() + this.clockOffsetMs).toUTCString()) : undefined;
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
        const [, selected] = /^\s*SELECT\s+(\w+)/i.exec(list) ?? [];
        values = new Set(
          this.select(list)
            .map((record) => record[selected])
            .filter((value) => value !== null),
        );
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

  /** `SELECT Field, COUNT(Id) alias FROM ... GROUP BY Field`. Null for any other query. */
  private selectGroups(query: string): SfRecord[] | null {
    const match = /^\s*SELECT\s+(\w+),\s*COUNT\(Id\)\s+(\w+)\s+(FROM\s[\s\S]+?)\s+GROUP BY\s+(\w+)\s*$/i.exec(query);
    if (!match) {
      return null;
    }
    const [, field, alias, tail] = match;
    const counts = new Map<unknown, number>();
    this.select(`SELECT ${field} ${tail}`).forEach((record) => counts.set(record[field], (counts.get(record[field]) ?? 0) + 1));
    return Array.from(counts, ([value, count]) => ({ [field]: value, [alias]: count }));
  }

  private createChildSelect({ childSObject, field }: ChildRelationship, tail: string): (parentId: string) => SfRecord[] {
    const [, conditions = '', rest = ''] = /^\s*(?:WHERE\s+([\s\S]+?))?(\s*(?:ORDER BY|LIMIT)[\s\S]*)?$/i.exec(tail) ?? [];
    if (conditions || rest) {
      return (parentId) =>
        this.select(
          `SELECT Id FROM ${childSObject} WHERE ${field} = '${parentId}'${conditions ? ` AND (${conditions})` : ''} ${rest.trim()}`.trim(),
        );
    }
    // Going through all records once is enough, however many parents there are
    const children = new Map<unknown, SfRecord[]>();
    this.select(`SELECT Id, ${field} FROM ${childSObject}`).forEach(({ Id, [field]: parentId }) => {
      const siblings = children.get(parentId) ?? [];
      siblings.push({ Id });
      children.set(parentId, siblings);
    });
    return (parentId) => children.get(parentId) ?? [];
  }

  private select(query: string): SfRecord[] {
    // Child sub-selects are taken out first, so the rest reads like any other query
    const nestedSelects: { name: string; tail: string }[] = [];
    const soql = query.replace(/,\s*\(SELECT Id FROM (\w+)([^()]*(?:\([^()]*\)[^()]*)*)\)/gi, (_, name, tail) => {
      nestedSelects.push({ name, tail });
      return '';
    });
    if (nestedSelects.length > 20) {
      throw Object.assign(new Error('Maximum 20 child relationships'), { status: 400, errorCode: 'MALFORMED_QUERY' });
    }
    const match =
      /^\s*SELECT\s+([\s\S]+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+([\s\S]+?))?(?:\s+ORDER BY\s+([\s\S]+?))?(?:\s+LIMIT\s+(\d+))?\s*$/i.exec(soql);
    if (!match) {
      throw Object.assign(new Error(`cannot parse: ${soql}`), { status: 400, errorCode: 'MALFORMED_QUERY' });
    }
    const [, fieldList, sobject, where, orderBy, limit] = match;
    const describe = this.describes.get(sobject);
    const nested = nestedSelects.map(({ name, tail }) => {
      const relationship = describe?.childRelationships.find(({ relationshipName }) => relationshipName === name);
      if (!relationship) {
        throw Object.assign(new Error(`Didn't understand relationship '${name}'`), { status: 400, errorCode: 'INVALID_TYPE' });
      }
      return { name, getChildren: this.createChildSelect(relationship, tail) };
    });
    const fields = fieldList.split(',').map((field) => field.trim());
    if (fields[0] !== 'COUNT()') {
      fields.forEach((field) => {
        if (!describe?.fields.some(({ name }) => name === field)) {
          throw Object.assign(new Error(`No such column '${field}' on entity '${sobject}'`), { status: 400, errorCode: 'INVALID_FIELD' });
        }
      });
    }
    let records = this.rows(sobject).filter((record) => !this.isHidden(sobject, record));
    if (where) {
      records = records.filter(this.buildPredicate(where));
    }
    if (orderBy) {
      const terms = orderBy.split(',').map((term) => {
        const [, field, descending] = /^\s*(\w+)(\s+DESC)?(?:\s+NULLS\s+(?:FIRST|LAST))?\s*$/i.exec(term) ?? [];
        return { field, sign: descending ? -1 : 1 };
      });
      records = [...records].sort((recordA, recordB) =>
        terms.reduce(
          (result, { field, sign }) => result || String(recordA[field] ?? '').localeCompare(String(recordB[field] ?? '')) * sign,
          0,
        ),
      );
    }
    if (limit) {
      records = records.slice(0, Number(limit));
    }
    if (fields[0] === 'COUNT()') {
      return records;
    }
    return records.map((record) => {
      const row = Object.fromEntries(fields.map((field) => [field, record[field] ?? null]));
      nested.forEach(({ name, getChildren }) => {
        const children = getChildren(record.Id);
        // Without children there is no list at all
        row[name] = children.length ? { done: this.nestedDone, records: children } : null;
      });
      return row;
    });
  }

  async count(soql: string) {
    return this.select(soql).length;
  }

  async queryPages(soql: string, onPage: (records: SfRecord[]) => Promise<void>) {
    this.queries.push(soql);
    if (soql.includes(' FROM EntityDefinition ')) {
      return onPage([{ Id: '000000000000000AAA', InternalSharingModel: this.sharingModel }]);
    }
    if (/ FROM (PermissionSetAssignment|ObjectPermissions) /.test(soql)) {
      return onPage(this.canViewAllData && soql.includes('PermissionsViewAllData') ? [{ Id: '0Pa000000000001AAA' }] : []);
    }
    const records = this.selectGroups(soql) ?? this.select(soql);
    if (!records.length) {
      await onPage([]);
    }
    for (let i = 0; i < records.length; i += this.pageSize) {
      await onPage(records.slice(i, i + this.pageSize).map((record) => ({ ...record })));
    }
  }

  async bulkCreateJob(op: 'insert' | 'update' | 'delete', sobject: string) {
    if (this.refuseBulk) {
      throw Object.assign(new Error('Entity is not supported by the Bulk API'), { status: 400, errorCode: 'InvalidJob' });
    }
    const jobId = `750${String(this.jobs.size + 1).padStart(12, '0')}`;
    this.jobs.set(jobId, { op, sobject, closed: false, batches: [] });
    return jobId;
  }

  async bulkSubmit(jobId: string, csv: string): Promise<BulkBatchRef> {
    const job = this.jobs.get(jobId);
    if (!job || job.closed) {
      throw Object.assign(new Error('The job is closed'), { status: 400, errorCode: 'InvalidJobState' });
    }
    this.beforeBulkSubmit();
    const [header, ...rows] = parseCsv(csv);
    const batchId = `751${String(this.bulkResultsById.size + 1).padStart(12, '0')}`;
    const records = rows.map((row) =>
      Object.fromEntries(header.flatMap((name, i) => (row[i] === '' ? [] : [[name, row[i] === '#N/A' ? null : row[i]]]))),
    );
    this.bulkResultsById.set(batchId, this.write(job.op, job.sobject, records));
    job.batches.push(batchId);
    this.afterBulkSubmit();
    return { jobId, batchId };
  }

  async bulkListBatches(jobId: string) {
    return (this.jobs.get(jobId)?.batches ?? []).map((batchId) => ({ jobId, batchId }));
  }

  async bulkPoll(): Promise<BulkBatchStatus> {
    return { state: 'completed' };
  }

  async bulkResults({ batchId }: BulkBatchRef) {
    return this.bulkResultsById.get(batchId) ?? [];
  }

  async bulkCloseJob(jobId: string) {
    const job = this.jobs.get(jobId);
    if (job) {
      job.closed = true;
    }
  }

  async collections(op: 'insert' | 'update' | 'delete', sobject: string, records: SfRecord[]): Promise<CollectionResult[]> {
    if (records.length > 200) {
      throw Object.assign(new Error('Too many records'), { status: 400, errorCode: 'LIMIT_EXCEEDED' });
    }
    return this.write(op, sobject, records);
  }

  /** Deletes a record with its detail records, and empties the other lookups that point at it */
  private remove(sobject: string, id: string) {
    this.table(sobject).delete(id);
    this.describes.forEach(({ name: childObject, fields }) => {
      fields
        .filter(({ type, referenceTo }) => type === 'reference' && referenceTo?.includes(sobject))
        .forEach((field) => {
          this.rows(childObject)
            .filter((child) => child[field.name] === id)
            .forEach((child) => {
              if ((field as Field & { cascadeDelete?: boolean }).cascadeDelete) {
                this.remove(childObject, child.Id);
              } else {
                child[field.name] = null;
              }
            });
        });
    });
  }

  private write(op: 'insert' | 'update' | 'delete', sobject: string, records: SfRecord[]): CollectionResult[] {
    const table = this.table(sobject);
    this.beforeWrite(op, sobject, records);
    this.calls.push({ op, sobject, count: records.length });
    const results = records.map((record): CollectionResult => {
      const fail = (error: RecordError): CollectionResult => ({ id: null, success: false, errors: [error] });
      const stored = record.Id ? table.get(record.Id) : undefined;
      if (stored && this.isHidden(sobject, stored)) {
        return fail({ code: 'INSUFFICIENT_ACCESS_OR_READONLY', message: 'insufficient access rights on object id' });
      }
      if (op === 'delete') {
        if (!table.has(record.Id)) {
          return fail({ code: 'ENTITY_IS_DELETED', message: 'entity is deleted' });
        }
        this.remove(sobject, record.Id);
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
          ({ name, nillable, createable, defaultedOnCreate }) =>
            createable && !nillable && !defaultedOnCreate && (record[name] === undefined || record[name] === null),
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
        this.automation(sobject, table.get(Id) as SfRecord);
        return { id: Id, success: true, errors: [] };
      }
      const existing = table.get(record.Id);
      if (!existing) {
        return fail({ code: 'ENTITY_IS_DELETED', message: 'entity is deleted' });
      }
      table.set(record.Id, this.stamp({ ...existing, ...record }, false));
      this.automation(sobject, table.get(record.Id) as SfRecord);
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
