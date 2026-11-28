/**
 * Jetstream-owned view model for an analyzed Apex debug log.
 *
 * The UI only ever sees these types, never `@apexdevtools/apex-log-parser` types directly, so upstream 0.x API changes
 * stay contained in `normalize-apex-log.ts`. Everything here must be structured-cloneable because it crosses the
 * worker boundary.
 *
 * Line numbers:
 * - `lineNumber` is the 1-based line in the raw log text, used for "jump to raw log".
 * - `sourceLine` is the Apex source line the log line states (e.g. `[12]`), or null when it states none.
 */

export type LogEventCategory =
  | 'execution'
  | 'code-unit'
  | 'apex'
  | 'trigger'
  | 'flow'
  | 'workflow'
  | 'validation'
  | 'soql'
  | 'sosl'
  | 'dml'
  | 'callout'
  | 'exception'
  | 'debug'
  | 'system'
  | 'other';

export type LogIssueSeverity = 'fatal' | 'error' | 'warning';

export interface LogIssueItem {
  id: string;
  severity: LogIssueSeverity;
  summary: string;
  description: string | null;
  lineNumber: number | null;
}

export interface LogExceptionItem {
  id: string;
  type: 'EXCEPTION_THROWN' | 'FATAL_ERROR';
  message: string;
  /** null when the parser cannot tell */
  isCaught: boolean | null;
  lineNumber: number | null;
  sourceLine: number | null;
}

export type GovernorLimitUnit = 'count' | 'millisecond' | 'byte';

export interface GovernorLimitRow {
  key: string;
  label: string;
  unit: GovernorLimitUnit;
  used: number;
  limit: number | null;
  percentUsed: number | null;
  /** Highest value reached across all limit snapshots */
  peak: number;
}

export interface LimitUsage {
  used: number;
  limit: number | null;
}

export interface CallTreeNode {
  id: string;
  eventType: string;
  category: LogEventCategory;
  label: string;
  namespace: string;
  lineNumber: number | null;
  sourceLine: number | null;
  totalNs: number;
  selfNs: number;
  soqlCount: number;
  dmlCount: number;
  rowCount: number;
  exceptionCount: number;
  children?: CallTreeNode[];
}

export interface AggregatedMethodRow {
  id: string;
  label: string;
  category: LogEventCategory;
  namespace: string;
  calls: number;
  selfNs: number;
  /** Total time, excluding time already counted by a recursive ancestor of the same method */
  totalNs: number;
  avgSelfNs: number;
  percentOfTotal: number;
  /** First occurrence, for jump-to-raw */
  lineNumber: number | null;
}

export interface SoqlExecutionRow {
  id: string;
  query: string;
  normalizedQuery: string;
  rows: number | null;
  durationNs: number;
  aggregations: number | null;
  relativeCost: number | null;
  leadingOperation: string | null;
  sObjectType: string | null;
  namespace: string;
  /** Nearest Apex method / code unit / flow that ran the query */
  caller: string | null;
  lineNumber: number | null;
  sourceLine: number | null;
}

export interface SoqlGroupedRow {
  id: string;
  query: string;
  normalizedQuery: string;
  count: number;
  totalRows: number;
  totalDurationNs: number;
  maxDurationNs: number;
  maxRelativeCost: number | null;
  isDuplicate: boolean;
  sourceLines: number[];
  callers: string[];
  lineNumber: number | null;
}

export interface DmlExecutionRow {
  id: string;
  operation: string;
  sObjectType: string;
  rows: number | null;
  durationNs: number;
  namespace: string;
  caller: string | null;
  lineNumber: number | null;
  sourceLine: number | null;
}

export interface DmlGroupedRow {
  id: string;
  operation: string;
  sObjectType: string;
  count: number;
  totalRows: number;
  totalDurationNs: number;
  lineNumber: number | null;
}

export interface SoslExecutionRow {
  id: string;
  query: string;
  rows: number | null;
  durationNs: number;
  caller: string | null;
  lineNumber: number | null;
  sourceLine: number | null;
}

export type AutomationType = 'Trigger' | 'Flow' | 'Process Builder' | 'Validation Rule' | 'Workflow Rule';
export type AutomationOutcome = 'PASS' | 'FAIL' | 'ERROR' | null;

export interface AutomationEventRow {
  id: string;
  sequence: number;
  type: AutomationType;
  name: string;
  /** SObject the automation ran against, when the log states it */
  sObjectType: string | null;
  outcome: AutomationOutcome;
  details: string | null;
  durationNs: number;
  soqlCount: number;
  dmlCount: number;
  lineNumber: number | null;
}

export interface UserDebugRow {
  id: string;
  timestamp: string;
  elapsedNs: number;
  level: string;
  message: string;
  lineNumber: number | null;
  sourceLine: number | null;
}

export interface AnalyzedApexLogSummary {
  totalDurationNs: number;
  cpuTimeMs: LimitUsage | null;
  soqlQueries: LimitUsage & { totalRows: number };
  dmlStatements: LimitUsage & { totalRows: number };
  heapSize: LimitUsage | null;
  callouts: LimitUsage | null;
  exceptionCount: number;
  hasFatalError: boolean;
  /** First fatal error, or first uncaught exception */
  primaryException: LogExceptionItem | null;
  automationCount: number;
  userDebugCount: number;
}

export interface AnalyzedApexLog {
  isValidApexLog: boolean;
  parseTimeMs: number;
  lineCount: number;
  byteLength: number;
  apiVersion: string | null;
  namespaces: string[];
  /** As the header states them, e.g. `{ APEX_CODE: 'FINEST', DB: 'INFO' }` */
  logLevels: Record<string, string>;
  isTruncated: boolean;
  missingCategoriesWarning: string[];
  parsingErrors: string[];

  summary: AnalyzedApexLogSummary;

  issues: LogIssueItem[];
  exceptions: LogExceptionItem[];

  /** `ALL_NAMESPACES` holds the combined totals */
  limitsByNamespace: Record<string, GovernorLimitRow[]>;

  callTree: CallTreeNode[];
  callTreeNodeCount: number;
  /** True when the tree was capped at `CALL_TREE_NODE_LIMIT` nodes */
  isCallTreeTruncated: boolean;
  topMethods: AggregatedMethodRow[];

  soqlExecutions: SoqlExecutionRow[];
  soqlGrouped: SoqlGroupedRow[];
  dmlExecutions: DmlExecutionRow[];
  dmlGrouped: DmlGroupedRow[];
  soslExecutions: SoslExecutionRow[];

  automationEvents: AutomationEventRow[];

  userDebugEntries: UserDebugRow[];
}

export const ALL_NAMESPACES = '__ALL__';
