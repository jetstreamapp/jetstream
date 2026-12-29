import type { EngineContext } from './context';
import { MigrationPausedError, type SfRecord } from './types';

const PUBLIC_SHARING_MODELS = ['Read', 'ReadWrite', 'ReadWriteTransfer', 'FullAccess'];

/** The answer that does not depend on the object */
const ALL_OBJECTS = '*';

const answers = new WeakMap<EngineContext, Map<string, Promise<boolean>>>();

function remember(context: EngineContext, key: string, read: () => Promise<boolean>): Promise<boolean> {
  const known = answers.get(context) ?? new Map<string, Promise<boolean>>();
  answers.set(context, known);
  const answer = known.get(key) ?? read();
  known.set(key, answer);
  return answer;
}

async function findsAny(context: EngineContext, soql: string, isMatch: (record: SfRecord) => boolean = () => true): Promise<boolean> {
  let isFound = false;
  try {
    await context.target.queryPages(
      soql,
      async (records) => {
        isFound ||= records.some(isMatch);
      },
      { signal: context.signal },
    );
  } catch {
    // Not every user may read permissions. Then nothing is known, which is the careful answer.
    if (context.signal.aborted) {
      throw new MigrationPausedError();
    }
  }
  return isFound;
}

async function readVisibility(context: EngineContext, sobject: string): Promise<boolean> {
  const { userId } = context.targetInfo;
  const assignments = `PermissionSetAssignment WHERE AssigneeId = '${userId}'`;
  return (
    (await remember(context, ALL_OBJECTS, () =>
      findsAny(context, `SELECT Id FROM ${assignments} AND PermissionSet.PermissionsViewAllData = true LIMIT 1`),
    )) ||
    (await findsAny(
      context,
      `SELECT Id FROM ObjectPermissions WHERE SobjectType = '${sobject}' AND PermissionsViewAllRecords = true AND ParentId IN (SELECT PermissionSetId FROM ${assignments}) LIMIT 1`,
    )) ||
    // Filtered here, because EntityDefinition can only be filtered by a few of its fields
    (await findsAny(
      context,
      `SELECT QualifiedApiName, InternalSharingModel FROM EntityDefinition WHERE QualifiedApiName = '${sobject}'`,
      ({ InternalSharingModel }) => PUBLIC_SHARING_MODELS.includes(String(InternalSharingModel)),
    ))
  );
}

/**
 * Whether it is certain that the running user sees every record of an object. Only then does a record that is not found
 * not exist: otherwise it may be there, shared with others only. Asked once per stage.
 */
export function canSeeEveryRecord(context: EngineContext, sobject: string): Promise<boolean> {
  return remember(context, sobject, () => readVisibility(context, sobject));
}
