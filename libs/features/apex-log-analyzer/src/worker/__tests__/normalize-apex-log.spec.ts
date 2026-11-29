import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_NAMESPACES, CallTreeNode } from '../../types/apex-log-analysis.types';
import { analyzeApexLog, normalizeSoql } from '../normalize-apex-log';

function readFixture(name: string) {
  return readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
}

function flattenTree(nodes: CallTreeNode[]): CallTreeNode[] {
  return nodes.flatMap((node) => [node, ...flattenTree(node.children ?? [])]);
}

describe('analyzeApexLog', () => {
  describe('standard apex + dml + triggers fixture', () => {
    it('extracts header, summary and governor limits', async () => {
      const text = readFixture('standard-apex-dml.log.txt');
      const result = await analyzeApexLog(text);

      expect(result.isValidApexLog).toBe(true);
      expect(result.apiVersion).toBe('68.0');
      expect(result.logLevels).toMatchObject({ APEX_CODE: 'FINE', DB: 'FINEST', WORKFLOW: 'FINE' });
      expect(result.isTruncated).toBe(false);
      expect(result.missingCategoriesWarning).toEqual([]);
      expect(result.summary.cpuTimeMs).toEqual({ used: 177, limit: 10000 });
      expect(result.summary.soqlQueries).toEqual({ used: 3, limit: 100, totalRows: expect.any(Number) });
      expect(result.summary.dmlStatements.used).toBeGreaterThanOrEqual(5);
      expect(result.summary.exceptionCount).toBe(0);
      expect(result.summary.hasFatalError).toBe(false);
      expect(result.limitsByNamespace[ALL_NAMESPACES].find(({ key }) => key === 'cpuTime')).toMatchObject({ used: 177, limit: 10000 });
    });

    it('maps every displayed row to the matching raw log line', async () => {
      const text = readFixture('standard-apex-dml.log.txt');
      const lines = text.split(/\r?\n/);
      const result = await analyzeApexLog(text);

      const dml = result.dmlExecutions[0];
      expect(dml).toMatchObject({ operation: 'Insert', sObjectType: 'Account', sourceLine: 4 });
      expect(lines[(dml.lineNumber as number) - 1]).toContain('|DML_BEGIN|');

      for (const entry of result.userDebugEntries) {
        expect(lines[(entry.lineNumber as number) - 1]).toContain('|USER_DEBUG|');
      }
      for (const node of flattenTree(result.callTree)) {
        expect(node.lineNumber).not.toBeNull();
      }
    });

    it('extracts user debug statements with levels', async () => {
      const result = await analyzeApexLog(readFixture('standard-apex-dml.log.txt'));
      expect(result.userDebugEntries.map(({ level, message, sourceLine }) => ({ level, message, sourceLine }))).toEqual([
        { level: 'DEBUG', message: 'Starting standard scenario', sourceLine: 1 },
        { level: 'WARN', message: 'Inserted 3', sourceLine: 5 },
        { level: 'ERROR', message: 'Done', sourceLine: 12 },
      ]);
      expect(result.userDebugEntries[0].timestamp).toMatch(/^\d{2}:\d{2}:\d{2}\.\d+$/);
    });

    it('builds a call tree without noise events', async () => {
      const result = await analyzeApexLog(readFixture('standard-apex-dml.log.txt'));
      const nodes = flattenTree(result.callTree);
      expect(result.callTree[0].category).toBe('execution');
      expect(nodes.some(({ eventType }) => eventType === 'CUMULATIVE_LIMIT_USAGE')).toBe(false);
      expect(nodes.some(({ eventType }) => eventType === 'SOQL_EXECUTE_EXPLAIN')).toBe(false);
      const insert = nodes.find(({ eventType, label }) => eventType === 'DML_BEGIN' && label.includes('Insert'));
      expect(insert?.dmlCount).toBe(1);
      expect(nodes.filter(({ category }) => category === 'validation').length).toBeGreaterThan(0);
      expect(result.isCallTreeTruncated).toBe(false);
    });

    it('builds an automation timeline in execution order', async () => {
      const result = await analyzeApexLog(readFixture('standard-apex-dml.log.txt'));
      const { automationEvents } = result;
      expect(automationEvents.map(({ sequence }) => sequence)).toEqual(automationEvents.map((_, index) => index + 1));
      expect(automationEvents.find(({ type }) => type === 'Flow')).toMatchObject({ name: 'AccountTriggerFlow', sObjectType: 'Account' });
      expect(automationEvents.find(({ type }) => type === 'Validation Rule')).toMatchObject({
        name: 'Error_if_name_contains_Account',
        outcome: 'PASS',
        sObjectType: 'Account',
      });
      expect(automationEvents.some(({ type }) => type === 'Workflow Rule')).toBe(true);
    });
  });

  it('flags failing validation rules', async () => {
    const result = await analyzeApexLog(readFixture('flow-validation.log.txt'));
    const failed = result.automationEvents.filter(({ outcome }) => outcome === 'FAIL');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ type: 'Validation Rule', name: 'Error_if_name_contains_Account' });
    expect(failed[0].details).toContain('Bad Account Name');
  });

  it('groups repeated queries and flags N+1 duplicates', async () => {
    const result = await analyzeApexLog(readFixture('n-plus-one-soql.log.txt'));
    expect(result.soqlExecutions).toHaveLength(51);
    const [contactQuery, countQuery] = result.soqlGrouped;
    expect(contactQuery).toMatchObject({
      query: 'SELECT Id, Name FROM Contact WHERE AccountId = :tmpVar1',
      count: 30,
      isDuplicate: true,
      sourceLines: [4],
    });
    expect(countQuery).toMatchObject({ count: 20, isDuplicate: true });
    expect(result.soqlGrouped.find(({ count }) => count === 1)?.isDuplicate).toBe(false);
    expect(contactQuery.maxRelativeCost).toBeCloseTo(0.067);
    // Heap comes from the limit block's stated usage, never the parser's derived peak
    expect(result.summary.heapSize).toEqual({ used: 38919, limit: 10000000 });

    // Aggregation counts every call of a method
    const mod = result.topMethods.find(({ label }) => label.includes('Math.mod'));
    expect(mod?.calls).toBeGreaterThan(1);
  });

  it('extracts exceptions and fatal errors', async () => {
    const result = await analyzeApexLog(readFixture('fatal-exception.log.txt'));
    expect(result.summary.hasFatalError).toBe(true);
    expect(result.summary.exceptionCount).toBe(2);
    expect(result.exceptions[0]).toMatchObject({ type: 'EXCEPTION_THROWN', message: 'System.MathException: Divide by 0', isCaught: true });
    expect(result.summary.primaryException).toMatchObject({ type: 'FATAL_ERROR' });
    expect(result.summary.primaryException?.message).toContain('NullPointerException');
    expect(result.issues.find(({ severity }) => severity === 'fatal')?.lineNumber).toBe(result.summary.primaryException?.lineNumber);
  });

  it('warns about low log levels', async () => {
    const result = await analyzeApexLog(readFixture('low-log-levels.log.txt'));
    expect(result.missingCategoriesWarning.join('\n')).toContain('Database level was NONE');
    expect(result.missingCategoriesWarning.join('\n')).toContain('Apex Code level was DEBUG');
    expect(result.missingCategoriesWarning.join('\n')).toContain('Workflow level was NONE');
  });

  it('detects truncated logs', async () => {
    const result = await analyzeApexLog(readFixture('truncated.log.txt'));
    expect(result.isTruncated).toBe(true);
    expect(result.issues.some(({ severity }) => severity === 'warning' || severity === 'error')).toBe(true);
  });

  it('handles empty and non-log text without throwing', async () => {
    const empty = await analyzeApexLog('');
    expect(empty.isValidApexLog).toBe(false);
    const garbage = await analyzeApexLog('hello world\nthis is not a debug log');
    expect(garbage.isValidApexLog).toBe(false);
    expect(garbage.callTree).toEqual([]);
  });

  it('caps the call tree on degenerate logs', async () => {
    const header =
      '68.0 APEX_CODE,FINE;DB,INFO\n11:00:00.0 (1)|EXECUTION_STARTED\n11:00:00.0 (2)|CODE_UNIT_STARTED|[EXTERNAL]|execute_anonymous_apex\n';
    const body: string[] = [];
    for (let i = 0; i < 30_000; i++) {
      body.push(`11:00:00.0 (${10 + i * 2})|METHOD_ENTRY|[1]|01p000000000001|Foo.bar()`);
      body.push(`11:00:00.0 (${11 + i * 2})|METHOD_EXIT|[1]|01p000000000001|Foo.bar()`);
    }
    const footer = '\n11:00:00.1 (100000)|CODE_UNIT_FINISHED|execute_anonymous_apex\n11:00:00.1 (100001)|EXECUTION_FINISHED\n';
    const result = await analyzeApexLog(header + body.join('\n') + footer);
    expect(result.isCallTreeTruncated).toBe(true);
    expect(result.callTreeNodeCount).toBe(25_000);
    expect(result.topMethods.find(({ label }) => label === 'Foo.bar()')?.calls).toBe(30_000);
  });
});

describe('normalizeSoql', () => {
  it('replaces literals and collapses whitespace', () => {
    expect(normalizeSoql("SELECT Id FROM Account WHERE Name = 'Acme'  AND  NumberOfEmployees > 10 LIMIT 5")).toBe(
      'SELECT Id FROM Account WHERE Name = ? AND NumberOfEmployees > ? LIMIT ?',
    );
    expect(normalizeSoql('SELECT Id FROM Contact WHERE AccountId = :tmpVar1')).toBe('SELECT Id FROM Contact WHERE AccountId = :tmpVar1');
  });
});
