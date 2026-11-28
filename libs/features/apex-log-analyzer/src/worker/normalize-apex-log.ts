import type { ApexEvent, ApexLog, Columns, EventOf, Kind, Limits } from '@apexdevtools/apex-log-parser';
import { LIMIT_METRICS, eventType, parse } from '@apexdevtools/apex-log-parser';
import {
  ALL_NAMESPACES,
  AggregatedMethodRow,
  AnalyzedApexLog,
  AutomationEventRow,
  CallTreeNode,
  DmlExecutionRow,
  DmlGroupedRow,
  GovernorLimitRow,
  GovernorLimitUnit,
  LimitUsage,
  LogEventCategory,
  LogExceptionItem,
  LogIssueItem,
  SoqlExecutionRow,
  SoqlGroupedRow,
  SoslExecutionRow,
  UserDebugRow,
} from '../types/apex-log-analysis.types';

/** Guards against degenerate (e.g. deeply recursive) logs producing a tree too large to render */
export const CALL_TREE_NODE_LIMIT = 25_000;
const TOP_METHODS_LIMIT = 500;

/** Event kinds that never appear in the call tree; they are noise for a profiling view */
const CALL_TREE_EXCLUDED_KINDS = new Set<Kind>(['limits', 'heap', 'variable', 'statement']);

const LIMIT_LABELS: Record<keyof Limits, string> = {
  cpuTime: 'Maximum CPU time',
  soqlQueries: 'SOQL queries',
  queryRows: 'Query rows',
  soslQueries: 'SOSL queries',
  dmlStatements: 'DML statements',
  dmlRows: 'DML rows',
  heapSize: 'Maximum heap size',
  callouts: 'Callouts',
  emailInvocations: 'Email invocations',
  futureCalls: 'Future calls',
  queueableJobsAddedToQueue: 'Queueable jobs added to the queue',
  publishImmediateDml: 'Publish immediate DML',
  mobileApexPushCalls: 'Mobile Apex push calls',
};

const TRIGGER_CODE_UNIT_REGEX = /\son\s+(\S+)\s+trigger event\s+(\S+)/i;
const USER_DEBUG_PREFIX_REGEX = /^[A-Z]+ \| /;

export async function analyzeApexLog(logText: string): Promise<AnalyzedApexLog> {
  const startTime = performance.now();
  const log = await parse(logText);
  const result = normalizeApexLog(log, logText);
  result.parseTimeMs = Math.round(performance.now() - startTime);
  return result;
}

/**
 * Converts a parsed log into the Jetstream view model.
 * Pure (apart from reading the parser's lazy views), so it can run on either thread and is unit-testable.
 */
export function normalizeApexLog(log: ApexLog, logText: string): AnalyzedApexLog {
  const { lineByEventId, lineCount } = buildLogLineIndex(log, logText);
  const columns = log.columns;
  const lineOf = (id: number): number | null => {
    const line = lineByEventId[id];
    return line > 0 ? line : null;
  };

  const categoryById = buildCategories(columns);
  const callerOf = (id: number) => findCaller(columns, categoryById, id);

  const exceptions = getExceptions(log, lineOf);
  const automationEvents = getAutomationEvents(log, columns, lineOf);
  const userDebugEntries = getUserDebugEntries(log, lineOf);
  const { callTree, callTreeNodeCount, isCallTreeTruncated } = buildCallTree(columns, categoryById, lineOf);
  const soqlExecutions = getSoqlExecutions(log, lineOf, callerOf);
  const dmlExecutions = getDmlExecutions(log, lineOf, callerOf);
  const finalLimits = log.limits.final;
  const hasLimitSnapshots = log.limits.snapshots.length > 0;

  const primaryException =
    exceptions.find(({ type }) => type === 'FATAL_ERROR') ?? exceptions.find(({ isCaught }) => isCaught === false) ?? null;

  const logLevels = log.debugLevelSettings.reduce((output: Record<string, string>, { token, level }) => {
    if (level) {
      output[token] = level;
    }
    return output;
  }, {});

  return {
    isValidApexLog: log.eventCount > 0,
    parseTimeMs: 0,
    lineCount,
    byteLength: log.size,
    apiVersion: getApiVersion(logText),
    namespaces: [...log.namespaces],
    logLevels,
    isTruncated: log.isTruncated,
    missingCategoriesWarning: getMissingCategoryWarnings(log),
    parsingErrors: log.parsingErrors.slice(0, 50),
    summary: {
      totalDurationNs: log.duration.total,
      cpuTimeMs: hasLimitSnapshots ? toLimitUsage(finalLimits.cpuTime) : null,
      soqlQueries: {
        ...(hasLimitSnapshots ? toLimitUsage(finalLimits.soqlQueries) : { used: log.soqlCount?.total ?? 0, limit: null }),
        totalRows: hasLimitSnapshots ? finalLimits.queryRows.used : (log.soqlRowCount?.total ?? 0),
      },
      dmlStatements: {
        ...(hasLimitSnapshots ? toLimitUsage(finalLimits.dmlStatements) : { used: log.dmlCount?.total ?? 0, limit: null }),
        totalRows: hasLimitSnapshots ? finalLimits.dmlRows.used : (log.dmlRowCount?.total ?? 0),
      },
      heapSize: hasLimitSnapshots
        ? { used: getHeapUsed(log), limit: finalLimits.heapSize.limit }
        : log.heapPeak
          ? { used: log.heapPeak, limit: null }
          : null,
      callouts: hasLimitSnapshots && finalLimits.callouts.used > 0 ? toLimitUsage(finalLimits.callouts) : null,
      exceptionCount: exceptions.length,
      hasFatalError: exceptions.some(({ type }) => type === 'FATAL_ERROR'),
      primaryException,
      automationCount: automationEvents.length,
      userDebugCount: userDebugEntries.length,
    },
    issues: getIssues(log, lineOf),
    exceptions,
    limitsByNamespace: getLimitsByNamespace(log),
    callTree,
    callTreeNodeCount,
    isCallTreeTruncated,
    topMethods: getTopMethods(columns, categoryById, lineOf, log.duration.total),
    soqlExecutions,
    soqlGrouped: groupSoql(soqlExecutions),
    dmlExecutions,
    dmlGrouped: groupDml(dmlExecutions),
    soslExecutions: getSoslExecutions(log, lineOf, callerOf),
    automationEvents,
    userDebugEntries,
  };
}

/**
 * The parser exposes Apex source line numbers but not where each event sits in the raw text.
 * Events are in log order, so a single forward pass matching each event's first line against the raw lines
 * recovers the 1-based log line for every event (a few ms even for large logs).
 */
export function buildLogLineIndex(log: ApexLog, logText: string): { lineByEventId: Int32Array; lineCount: number } {
  const lines = logText.split(/\r?\n/);
  const lineByEventId = new Int32Array(log.eventCount + 1);
  let cursor = 0;
  for (const event of log.events) {
    const logLine = event.logLine;
    let candidate = cursor;
    while (candidate < lines.length && lines[candidate] !== logLine) {
      candidate++;
    }
    if (candidate >= lines.length) {
      // Not found - leave unmapped and keep the cursor where it was so later events can still match
      lineByEventId[event.id] = 0;
      continue;
    }
    lineByEventId[event.id] = candidate + 1;
    cursor = candidate + 1;
  }
  return { lineByEventId, lineCount: lines.length };
}

function getApiVersion(logText: string): string | null {
  const match = /^(\d+\.\d+)\s/.exec(logText.slice(0, 32));
  return match ? match[1] : null;
}

function toSourceLine(lineNumber: number | 'EXTERNAL' | null): number | null {
  return typeof lineNumber === 'number' && lineNumber > 0 ? lineNumber : null;
}

function toLimitUsage({ used, limit }: { used: number; limit: number | null }): LimitUsage {
  return { used, limit };
}

/* -------------------------------------------------------------------------------------------------
 * Categories
 * -----------------------------------------------------------------------------------------------*/

function categoryOfCodeUnit(text: string | null): LogEventCategory {
  if (!text) {
    return 'code-unit';
  }
  if (TRIGGER_CODE_UNIT_REGEX.test(text) || text.startsWith('__sfdc_trigger/')) {
    return 'trigger';
  }
  if (text.startsWith('Flow:')) {
    return 'flow';
  }
  if (text.startsWith('Workflow:')) {
    return 'workflow';
  }
  if (text.startsWith('Validation:')) {
    return 'validation';
  }
  return 'code-unit';
}

function categoryOfKind(kind: Kind, isApexCall: boolean): LogEventCategory {
  switch (kind) {
    case 'execution':
      return 'execution';
    case 'method':
      return isApexCall ? 'apex' : 'system';
    case 'soql':
    case 'sosl':
    case 'dml':
    case 'callout':
    case 'flow':
    case 'workflow':
    case 'validation':
    case 'exception':
    case 'debug':
      return kind;
    case 'package':
      return 'code-unit';
    default:
      return 'other';
  }
}

const CATEGORY_CODES: LogEventCategory[] = [
  'execution',
  'code-unit',
  'apex',
  'trigger',
  'flow',
  'workflow',
  'validation',
  'soql',
  'sosl',
  'dml',
  'callout',
  'exception',
  'debug',
  'system',
  'other',
];

/** Category per event id, stored as an index into `CATEGORY_CODES` to keep memory flat on huge logs */
function buildCategories(columns: Columns): Uint8Array {
  const categories = new Uint8Array(columns.count + 1);
  for (let id = 1; id <= columns.count; id++) {
    const info = eventType(columns.type[id]);
    if (!info) {
      categories[id] = CATEGORY_CODES.indexOf('other');
      continue;
    }
    const category =
      info.kind === 'code-unit' ? categoryOfCodeUnit(columns.text.at(id)) : categoryOfKind(info.kind, columns.isApexCall[id] === 1);
    categories[id] = CATEGORY_CODES.indexOf(category);
  }
  return categories;
}

const CALLER_CATEGORIES = new Set<LogEventCategory>(['apex', 'trigger', 'code-unit', 'flow', 'workflow']);

function findCaller(columns: Columns, categoryById: Uint8Array, id: number): string | null {
  let parentId = columns.parent[id];
  while (parentId > 0) {
    if (CALLER_CATEGORIES.has(CATEGORY_CODES[categoryById[parentId]]) || columns.type[parentId] === FLOW_START_INTERVIEW_TYPE_ID) {
      return columns.text.at(parentId);
    }
    parentId = columns.parent[parentId];
  }
  return null;
}

const FLOW_START_INTERVIEW_TYPE_ID = eventType('FLOW_START_INTERVIEW_BEGIN').typeId;

/* -------------------------------------------------------------------------------------------------
 * Header warnings, issues and exceptions
 * -----------------------------------------------------------------------------------------------*/

const LEVEL_ORDER = ['NONE', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'FINE', 'FINER', 'FINEST'];

function isBelow(level: string | undefined, minimum: string) {
  return LEVEL_ORDER.indexOf(level ?? 'NONE') < LEVEL_ORDER.indexOf(minimum);
}

function getMissingCategoryWarnings(log: ApexLog): string[] {
  // Without a header we have nothing to compare against (e.g. a partial log pasted in)
  if (!log.debugLevelSettings.length) {
    return [];
  }
  const { database, apexCode, workflow, validation } = log.debugLevels;
  const warnings: string[] = [];
  if (isBelow(database, 'INFO')) {
    warnings.push(`Database level was ${database ?? 'NONE'}, SOQL and DML details are unavailable.`);
  }
  if (isBelow(apexCode, 'FINE')) {
    warnings.push(`Apex Code level was ${apexCode ?? 'NONE'}, method-level call tree and timings require FINE or higher.`);
  }
  if (isBelow(workflow, 'INFO')) {
    warnings.push(`Workflow level was ${workflow ?? 'NONE'}, flows and workflow rules are not included.`);
  }
  if (isBelow(validation, 'INFO')) {
    warnings.push(`Validation level was ${validation ?? 'NONE'}, validation rules are not included.`);
  }
  return warnings;
}

function getIssues(log: ApexLog, lineOf: (id: number) => number | null): LogIssueItem[] {
  return log.issues.map((issue, index) => ({
    id: `issue-${index}`,
    severity: issue.type === 'fatal' ? 'fatal' : issue.type === 'error' ? 'error' : 'warning',
    summary: issue.summary,
    description: issue.description || null,
    lineNumber: issue.event ? lineOf(issue.event.id) : null,
  }));
}

function getExceptions(log: ApexLog, lineOf: (id: number) => number | null): LogExceptionItem[] {
  return log.exceptions.map((event) => ({
    id: `exception-${event.id}`,
    type: event.type,
    message: event.text ?? event.type,
    isCaught: event.type === 'EXCEPTION_THROWN' ? event.details.isCaught : false,
    lineNumber: lineOf(event.id),
    sourceLine: toSourceLine(event.lineNumber),
  }));
}

/* -------------------------------------------------------------------------------------------------
 * Governor limits
 * -----------------------------------------------------------------------------------------------*/

function toLimitRows(final: Limits, peak: Limits): GovernorLimitRow[] {
  return (Object.keys(LIMIT_METRICS) as (keyof Limits)[]).map((key) => {
    const { used, limit, percentUsed } = final[key];
    return {
      key,
      label: LIMIT_LABELS[key] ?? key,
      unit: LIMIT_METRICS[key] as GovernorLimitUnit,
      used,
      limit,
      percentUsed,
      peak: Math.max(peak[key].used, used),
    };
  });
}

function getLimitsByNamespace(log: ApexLog): Record<string, GovernorLimitRow[]> {
  if (!log.limits.snapshots.length) {
    return {};
  }
  const output: Record<string, GovernorLimitRow[]> = {
    [ALL_NAMESPACES]: toLimitRows(log.limits.final, log.limits.peak),
  };
  for (const [namespace, { final, peak }] of log.limits.byNamespace) {
    output[namespace] = toLimitRows(final, peak);
  }
  const heapUsed = getHeapUsed(log);
  const heapRow = output[ALL_NAMESPACES].find(({ key }) => key === 'heapSize');
  if (heapRow && heapRow.used !== heapUsed) {
    heapRow.used = heapUsed;
    heapRow.peak = Math.max(heapRow.peak, heapUsed);
    heapRow.percentUsed = heapRow.limit ? (heapUsed / heapRow.limit) * 100 : null;
  }
  return output;
}

/**
 * The limit block's own heap figure is authoritative when it states one. The parser's `heapPeak`, derived from heap
 * events, is only a fallback for logs whose block states 0: on FINEST logs it can run far above the real usage
 * (a 14 MB real log reported 191 MB against a 6 MB limit).
 */
function getHeapUsed(log: ApexLog): number {
  const stated = log.limits.final.heapSize.used;
  return stated > 0 ? stated : (log.heapPeak ?? 0);
}

/* -------------------------------------------------------------------------------------------------
 * Call tree + aggregated methods
 * -----------------------------------------------------------------------------------------------*/

function isCallTreeEvent(columns: Columns, id: number): boolean {
  const info = eventType(columns.type[id]);
  if (!info || CALL_TREE_EXCLUDED_KINDS.has(info.kind)) {
    return false;
  }
  return columns.isFrame[id] === 1 || info.kind === 'exception';
}

function buildCallTree(
  columns: Columns,
  categoryById: Uint8Array,
  lineOf: (id: number) => number | null,
): { callTree: CallTreeNode[]; callTreeNodeCount: number; isCallTreeTruncated: boolean } {
  const callTree: CallTreeNode[] = [];
  /** Nearest included ancestor node for each event id, so excluded frames do not break the hierarchy */
  const nodeById = new Map<number, CallTreeNode>();
  const includedAncestor = new Int32Array(columns.count + 1);
  let callTreeNodeCount = 0;
  let isCallTreeTruncated = false;

  const { soqlCount, dmlCount, soqlRowCount, dmlRowCount, thrownCount } = columns;

  for (let id = 1; id <= columns.count; id++) {
    const parentId = columns.parent[id];
    const ancestorId = parentId > 0 ? (nodeById.has(parentId) ? parentId : includedAncestor[parentId]) : 0;
    includedAncestor[id] = ancestorId;

    if (!isCallTreeEvent(columns, id)) {
      continue;
    }
    if (callTreeNodeCount >= CALL_TREE_NODE_LIMIT) {
      isCallTreeTruncated = true;
      continue;
    }

    const eventTypeName = eventType(columns.type[id])?.type ?? 'UNKNOWN';
    const node: CallTreeNode = {
      id: `node-${id}`,
      eventType: eventTypeName,
      category: CATEGORY_CODES[categoryById[id]],
      label: columns.text.at(id) ?? eventTypeName,
      namespace: columns.namespace.at(id) ?? 'default',
      lineNumber: lineOf(id),
      sourceLine: columns.lineNumber[id] > 0 ? columns.lineNumber[id] : null,
      totalNs: columns.durationTotal[id],
      selfNs: columns.durationSelf[id],
      soqlCount: soqlCount?.total[id] ?? 0,
      dmlCount: dmlCount?.total[id] ?? 0,
      rowCount: (soqlRowCount?.total[id] ?? 0) + (dmlRowCount?.total[id] ?? 0),
      exceptionCount: thrownCount?.total[id] ?? 0,
    };
    nodeById.set(id, node);
    callTreeNodeCount++;

    const parentNode = ancestorId > 0 ? nodeById.get(ancestorId) : undefined;
    if (parentNode) {
      parentNode.children = parentNode.children ?? [];
      parentNode.children.push(node);
    } else {
      callTree.push(node);
    }
  }

  return { callTree, callTreeNodeCount, isCallTreeTruncated };
}

const AGGREGATED_CATEGORIES = new Set<LogEventCategory>([
  'apex',
  'system',
  'trigger',
  'code-unit',
  'flow',
  'workflow',
  'validation',
  'callout',
]);

function getTopMethods(
  columns: Columns,
  categoryById: Uint8Array,
  lineOf: (id: number) => number | null,
  totalDurationNs: number,
): AggregatedMethodRow[] {
  const rowsByKey = new Map<string, AggregatedMethodRow>();
  /** Active frames as [subtreeEnd, key], used to avoid double counting total time for recursive calls */
  const stack: [number, string][] = [];
  const activeKeys = new Map<string, number>();

  for (let id = 1; id <= columns.count; id++) {
    while (stack.length && stack[stack.length - 1][0] <= id) {
      const [, key] = stack.pop() as [number, string];
      const remaining = (activeKeys.get(key) ?? 1) - 1;
      if (remaining > 0) {
        activeKeys.set(key, remaining);
      } else {
        activeKeys.delete(key);
      }
    }

    const category = CATEGORY_CODES[categoryById[id]];
    if (columns.isFrame[id] !== 1 || !AGGREGATED_CATEGORIES.has(category)) {
      continue;
    }

    const label = columns.text.at(id) ?? eventType(columns.type[id])?.type ?? 'UNKNOWN';
    const key = `${category}|${label}`;
    let row = rowsByKey.get(key);
    if (!row) {
      row = {
        id: `method-${rowsByKey.size}`,
        label,
        category,
        namespace: columns.namespace.at(id) ?? 'default',
        calls: 0,
        selfNs: 0,
        totalNs: 0,
        avgSelfNs: 0,
        percentOfTotal: 0,
        lineNumber: lineOf(id),
      };
      rowsByKey.set(key, row);
    }
    row.calls++;
    row.selfNs += columns.durationSelf[id];
    if (!activeKeys.has(key)) {
      row.totalNs += columns.durationTotal[id];
    }

    stack.push([columns.subtreeEnd[id], key]);
    activeKeys.set(key, (activeKeys.get(key) ?? 0) + 1);
  }

  return Array.from(rowsByKey.values())
    .map((row) => ({
      ...row,
      avgSelfNs: row.calls ? row.selfNs / row.calls : 0,
      percentOfTotal: totalDurationNs ? (row.selfNs / totalDurationNs) * 100 : 0,
    }))
    .sort((a, b) => b.selfNs - a.selfNs)
    .slice(0, TOP_METHODS_LIMIT);
}

/* -------------------------------------------------------------------------------------------------
 * SOQL / DML / SOSL
 * -----------------------------------------------------------------------------------------------*/

/**
 * Normalizes a query so the same statement run with different bind values groups together.
 * Bind variables are already stable (`:tmpVar1`), literals are replaced.
 */
export function normalizeSoql(query: string): string {
  return query
    .replace(/'(?:[^'\\]|\\.)*'/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
}

function getSoqlExecutions(
  log: ApexLog,
  lineOf: (id: number) => number | null,
  callerOf: (id: number) => string | null,
): SoqlExecutionRow[] {
  return log.ofType('SOQL_EXECUTE_BEGIN').map((event) => {
    const query = event.text ?? '';
    const explain = event.details.explain;
    return {
      id: `soql-${event.id}`,
      query,
      normalizedQuery: normalizeSoql(query),
      rows: event.soqlRowCount?.self ?? null,
      durationNs: event.duration.total,
      aggregations: event.details.aggregations,
      relativeCost: explain?.relativeCost ?? null,
      leadingOperation: explain?.leadingOperationType ?? null,
      sObjectType: explain?.sObjectType ?? null,
      namespace: event.namespace,
      caller: callerOf(event.id),
      lineNumber: lineOf(event.id),
      sourceLine: toSourceLine(event.lineNumber),
    };
  });
}

function groupSoql(executions: SoqlExecutionRow[]): SoqlGroupedRow[] {
  const groups = new Map<string, SoqlGroupedRow>();
  for (const execution of executions) {
    let group = groups.get(execution.normalizedQuery);
    if (!group) {
      group = {
        id: `soql-group-${groups.size}`,
        query: execution.query,
        normalizedQuery: execution.normalizedQuery,
        count: 0,
        totalRows: 0,
        totalDurationNs: 0,
        maxDurationNs: 0,
        maxRelativeCost: null,
        isDuplicate: false,
        sourceLines: [],
        callers: [],
        lineNumber: execution.lineNumber,
      };
      groups.set(execution.normalizedQuery, group);
    }
    group.count++;
    group.totalRows += execution.rows ?? 0;
    group.totalDurationNs += execution.durationNs;
    group.maxDurationNs = Math.max(group.maxDurationNs, execution.durationNs);
    if (execution.relativeCost !== null) {
      group.maxRelativeCost = Math.max(group.maxRelativeCost ?? 0, execution.relativeCost);
    }
    if (execution.sourceLine && !group.sourceLines.includes(execution.sourceLine)) {
      group.sourceLines.push(execution.sourceLine);
    }
    if (execution.caller && !group.callers.includes(execution.caller)) {
      group.callers.push(execution.caller);
    }
  }
  return Array.from(groups.values())
    .map((group) => ({ ...group, isDuplicate: group.count > 1 }))
    .sort((a, b) => b.count - a.count || b.totalDurationNs - a.totalDurationNs);
}

function getDmlExecutions(log: ApexLog, lineOf: (id: number) => number | null, callerOf: (id: number) => string | null): DmlExecutionRow[] {
  return log.ofType('DML_BEGIN').map((event) => ({
    id: `dml-${event.id}`,
    operation: event.details.operation ?? 'Unknown',
    sObjectType: event.details.sObjectType ?? 'Unknown',
    rows: event.dmlRowCount?.self ?? null,
    durationNs: event.duration.total,
    namespace: event.namespace,
    caller: callerOf(event.id),
    lineNumber: lineOf(event.id),
    sourceLine: toSourceLine(event.lineNumber),
  }));
}

function groupDml(executions: DmlExecutionRow[]): DmlGroupedRow[] {
  const groups = new Map<string, DmlGroupedRow>();
  for (const execution of executions) {
    const key = `${execution.operation}|${execution.sObjectType}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        id: `dml-group-${groups.size}`,
        operation: execution.operation,
        sObjectType: execution.sObjectType,
        count: 0,
        totalRows: 0,
        totalDurationNs: 0,
        lineNumber: execution.lineNumber,
      };
      groups.set(key, group);
    }
    group.count++;
    group.totalRows += execution.rows ?? 0;
    group.totalDurationNs += execution.durationNs;
  }
  return Array.from(groups.values()).sort((a, b) => b.count - a.count || b.totalDurationNs - a.totalDurationNs);
}

function getSoslExecutions(
  log: ApexLog,
  lineOf: (id: number) => number | null,
  callerOf: (id: number) => string | null,
): SoslExecutionRow[] {
  return log.ofType('SOSL_EXECUTE_BEGIN').map((event) => ({
    id: `sosl-${event.id}`,
    query: event.text ?? '',
    rows: event.soslRowCount?.self ?? null,
    durationNs: event.duration.total,
    caller: callerOf(event.id),
    lineNumber: lineOf(event.id),
    sourceLine: toSourceLine(event.lineNumber),
  }));
}

/* -------------------------------------------------------------------------------------------------
 * Automation timeline
 * -----------------------------------------------------------------------------------------------*/

const FLOW_ERROR_TYPES = new Set([
  'FLOW_ELEMENT_ERROR',
  'FLOW_CREATE_INTERVIEW_ERROR',
  'FLOW_START_INTERVIEWS_ERROR',
  'FLOW_ELEMENT_FAULT',
]);

/** First flow error inside a frame's subtree, if any */
function findFlowError(log: ApexLog, columns: Columns, frameId: number): string | null {
  for (let id = frameId + 1; id < columns.subtreeEnd[frameId]; id++) {
    const typeName = eventType(columns.type[id])?.type;
    if (typeName && FLOW_ERROR_TYPES.has(typeName)) {
      const event = log.event(id);
      return event?.text ?? typeName;
    }
  }
  return null;
}

/** `Validation:Account:new` -> `Account`, `Flow:Account` -> `Account` */
function sObjectOfCodeUnit(text: string | null | undefined): string | null {
  if (!text) {
    return null;
  }
  const triggerMatch = TRIGGER_CODE_UNIT_REGEX.exec(text);
  if (triggerMatch) {
    return triggerMatch[1];
  }
  const [, sObject] = text.split(':');
  return sObject || null;
}

function nearestCodeUnitText(event: ApexEvent): string | null {
  let parent = event.parent;
  while (parent) {
    if (parent.type === 'CODE_UNIT_STARTED') {
      return parent.text;
    }
    parent = parent.parent;
  }
  return null;
}

function getAutomationEvents(log: ApexLog, columns: Columns, lineOf: (id: number) => number | null): AutomationEventRow[] {
  const rows: Omit<AutomationEventRow, 'sequence'>[] = [];
  const counts = (event: ApexEvent) => ({ soqlCount: event.soqlCount?.total ?? 0, dmlCount: event.dmlCount?.total ?? 0 });

  for (const event of log.ofType('CODE_UNIT_STARTED')) {
    const text = event.text ?? '';
    const triggerMatch = TRIGGER_CODE_UNIT_REGEX.exec(text);
    if (!triggerMatch) {
      continue;
    }
    rows.push({
      id: `automation-${event.id}`,
      type: 'Trigger',
      name: text.split(/\son\s/i)[0],
      sObjectType: triggerMatch[1],
      outcome: event.thrownCount?.total ? 'ERROR' : null,
      details: triggerMatch[2],
      durationNs: event.duration.total,
      ...counts(event),
      lineNumber: lineOf(event.id),
    });
  }

  for (const event of log.ofType('FLOW_START_INTERVIEW_BEGIN')) {
    const flowType =
      event.parent?.type === 'FLOW_START_INTERVIEWS_BEGIN'
        ? (event.parent as EventOf<'FLOW_START_INTERVIEWS_BEGIN'>).details.flowType
        : null;
    const flowError = findFlowError(log, columns, event.id);
    rows.push({
      id: `automation-${event.id}`,
      type: flowType === 'process-builder' ? 'Process Builder' : 'Flow',
      name: event.text ?? 'Unknown flow',
      sObjectType: sObjectOfCodeUnit(nearestCodeUnitText(event)),
      outcome: flowError ? 'ERROR' : null,
      details: flowError,
      durationNs: event.duration.total,
      ...counts(event),
      lineNumber: lineOf(event.id),
    });
  }

  // A validation rule is a leaf, its formula and PASS/FAIL outcome follow as sibling leaves
  for (const event of log.ofType('VALIDATION_RULE')) {
    const siblingsEnd = event.parent ? columns.subtreeEnd[event.parent.id] : columns.count + 1;
    let outcome: AutomationEventRow['outcome'] = null;
    let formula: string | null = null;
    for (let id = event.id + 1; id < siblingsEnd; id++) {
      const typeName = eventType(columns.type[id])?.type;
      if (typeName === 'VALIDATION_RULE') {
        break;
      }
      if (typeName === 'VALIDATION_FORMULA') {
        formula = log.event(id)?.text ?? null;
      } else if (typeName === 'VALIDATION_PASS') {
        outcome = 'PASS';
        break;
      } else if (typeName === 'VALIDATION_FAIL') {
        outcome = 'FAIL';
        break;
      } else if (typeName === 'VALIDATION_ERROR') {
        outcome = 'ERROR';
        formula = log.event(id)?.text ?? formula;
        break;
      }
    }
    rows.push({
      id: `automation-${event.id}`,
      type: 'Validation Rule',
      name: (event as EventOf<'VALIDATION_RULE'>).field('ruleName') ?? event.text ?? 'Unknown rule',
      sObjectType: sObjectOfCodeUnit(event.parent?.text),
      outcome,
      details: formula,
      durationNs: 0,
      soqlCount: 0,
      dmlCount: 0,
      lineNumber: lineOf(event.id),
    });
  }

  for (const event of log.ofType('WF_CRITERIA_BEGIN')) {
    // Stated as `[Account: Acme 001000000000001]`
    const record = event.field('record')?.replace(/^\[|\]$/g, '') ?? null;
    rows.push({
      id: `automation-${event.id}`,
      type: 'Workflow Rule',
      name: event.field('ruleName') ?? event.text ?? 'Unknown rule',
      sObjectType: record ? record.split(':')[0] : sObjectOfCodeUnit(nearestCodeUnitText(event)),
      outcome: null,
      details: record,
      durationNs: event.duration.total,
      ...counts(event),
      lineNumber: lineOf(event.id),
    });
  }

  // ids are in log order, so sorting by id gives execution order
  return rows
    .sort((a, b) => Number(a.id.split('-')[1]) - Number(b.id.split('-')[1]))
    .map((row, index) => ({ ...row, sequence: index + 1 }));
}

/* -------------------------------------------------------------------------------------------------
 * USER_DEBUG
 * -----------------------------------------------------------------------------------------------*/

function getUserDebugEntries(log: ApexLog, lineOf: (id: number) => number | null): UserDebugRow[] {
  return log.ofType('USER_DEBUG').map((event) => {
    const logLine = event.logLine;
    const timestampEnd = logLine.indexOf(' (');
    return {
      id: `debug-${event.id}`,
      timestamp: timestampEnd > 0 ? logLine.slice(0, timestampEnd) : '',
      elapsedNs: event.startTimestamp,
      level: event.debugLevel,
      message: (event.text ?? '').replace(USER_DEBUG_PREFIX_REGEX, ''),
      lineNumber: lineOf(event.id),
      sourceLine: toSourceLine(event.lineNumber),
    };
  });
}
