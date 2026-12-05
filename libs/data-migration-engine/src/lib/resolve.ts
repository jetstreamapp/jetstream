import type { EngineContext } from './context';
import { checkpoint, getDescribe } from './context';
import { getNameField } from './plan';
import { getReferencePolicy } from './recipe';
import { chunkValues, formatSoqlValue, normalizeMatchValue, quoteSoqlValue } from './soql';
import type { LedgerReference, OrgClient, ReferencePolicy, SfRecord } from './types';

const USER_IDENTITY_FIELDS = ['Name', 'Username', 'Email', 'FederationIdentifier', 'EmployeeNumber', 'IsActive'];
const IDENTITY_FIELDS: Record<string, string[]> = {
  User: USER_IDENTITY_FIELDS,
  Group: ['Name', 'DeveloperName', 'Type'],
  RecordType: ['Name', 'DeveloperName', 'SobjectType', 'NamespacePrefix'],
  Pricebook2: ['Name', 'IsStandard'],
};
/** Same-Id lookups stop for an object once this many references were tried without a single hit */
const SAME_ID_GIVE_UP_AFTER = 50;

/** Collects the rows of a `field IN (...)` query. Callers pass a bounded number of values. */
export async function queryIn(
  client: OrgClient,
  sobject: string,
  fields: string[],
  filterField: string,
  formattedValues: string[],
  signal?: AbortSignal,
  extraWhere = '',
): Promise<SfRecord[]> {
  const output: SfRecord[] = [];
  const select = Array.from(new Set(['Id', ...fields])).join(', ');
  for (const chunk of chunkValues(Array.from(new Set(formattedValues)))) {
    await client.queryPages(
      `SELECT ${select} FROM ${sobject} WHERE ${filterField} IN (${chunk.join(', ')})${extraWhere}`,
      async (records) => {
        output.push(...records);
      },
      { signal },
    );
  }
  return output;
}

/**
 * Sandbox usernames are the production username plus `.sandboxname`. Returns the usernames a source user could have
 * in the target, most likely first.
 */
export function getUsernameCandidates(username: string, sourceSandboxName: string | null, targetSandboxName: string | null): string[] {
  const lower = username.toLowerCase();
  const base = sourceSandboxName && lower.endsWith(`.${sourceSandboxName}`) ? lower.slice(0, -(sourceSandboxName.length + 1)) : lower;
  return Array.from(new Set([lower, ...(targetSandboxName ? [`${base}.${targetSandboxName}`] : []), base]));
}

/** Salesforce appends `.invalid` to email addresses in sandboxes so that nothing is delivered */
export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== 'string' || !email) {
    return null;
  }
  return email.toLowerCase().replace(/\.invalid$/, '');
}

type Resolution = Pick<LedgerReference, 'targetId' | 'method' | 'state'> &
  Partial<Pick<LedgerReference, 'matchedBy' | 'targetLabel' | 'candidateTargetIds'>>;

function resolved(target: SfRecord, method: 'sameId' | 'match', matchedBy: string, labelField = 'Name'): Resolution {
  return {
    targetId: target.Id,
    method,
    matchedBy,
    targetLabel: target[labelField] ? String(target[labelField]) : undefined,
    state: target.IsActive === false ? 'inactive' : 'resolved',
  };
}

async function matchUsers(context: EngineContext, references: LedgerReference[]): Promise<Map<string, Resolution>> {
  const output = new Map<string, Resolution>();
  const { target, sourceInfo, targetInfo, signal } = context;
  // Fields the running user cannot see in the target would fail the whole query
  const visibleFields = new Set((await getDescribe(context, 'target', 'User'))?.fields.map(({ name }) => name) ?? USER_IDENTITY_FIELDS);
  const fields = USER_IDENTITY_FIELDS.filter((fieldName) => visibleFields.has(fieldName));

  const candidatesById = new Map<string, string[]>();
  references.forEach(({ sourceId, identity }) => {
    if (typeof identity.Username === 'string') {
      candidatesById.set(sourceId, getUsernameCandidates(identity.Username, sourceInfo?.sandboxName ?? null, targetInfo.sandboxName));
    }
  });
  const usernames = Array.from(new Set(Array.from(candidatesById.values()).flat()));
  const byUsername = new Map(
    (
      await queryIn(
        target,
        'User',
        fields,
        'Username',
        usernames.map((value) => formatSoqlValue('string', value) as string),
        signal,
      )
    ).map((user) => [String(user.Username).toLowerCase(), user]),
  );
  references.forEach(({ sourceId }) => {
    const match = (candidatesById.get(sourceId) ?? []).map((username) => byUsername.get(username)).find(Boolean);
    if (match) {
      output.set(sourceId, resolved(match, 'match', 'Username'));
    }
  });

  const matchUnique = async (
    identityField: string,
    getValues: (value: unknown) => string[],
    normalize: (value: unknown) => string | null,
  ) => {
    // A reference an earlier field left ambiguous is still looked for: a later field may identify exactly one user
    const remaining = references.filter(({ sourceId, identity }) => !output.get(sourceId)?.targetId && normalize(identity[identityField]));
    if (!remaining.length || !fields.includes(identityField)) {
      return;
    }
    const values = Array.from(new Set(remaining.flatMap(({ identity }) => getValues(identity[identityField]))));
    const targetsByValue = new Map<string, SfRecord[]>();
    (
      await queryIn(
        target,
        'User',
        fields,
        identityField,
        values.map((value) => formatSoqlValue('string', value) as string),
        signal,
      )
    ).forEach((user) => {
      const key = normalize(user[identityField]);
      if (key) {
        targetsByValue.set(key, [...(targetsByValue.get(key) ?? []), user]);
      }
    });
    remaining.forEach(({ sourceId, identity }) => {
      const matches = targetsByValue.get(normalize(identity[identityField]) as string) ?? [];
      // Sandboxes often have several users sharing one value, so it is only trusted when it identifies exactly one
      if (matches.length === 1) {
        output.set(sourceId, resolved(matches[0], 'match', identityField));
      } else if (matches.length > 1) {
        output.set(sourceId, { targetId: null, method: 'none', state: 'ambiguous', candidateTargetIds: matches.map(({ Id }) => Id) });
      }
    });
  };

  await matchUnique('FederationIdentifier', (value) => [String(value)], normalizeMatchValue);
  await matchUnique(
    'Email',
    (value) => {
      const email = normalizeEmail(value) as string;
      return [email, `${email}.invalid`];
    },
    normalizeEmail,
  );
  await matchUnique('EmployeeNumber', (value) => [String(value)], normalizeMatchValue);
  return output;
}

async function matchGroups(context: EngineContext, references: LedgerReference[]): Promise<Map<string, Resolution>> {
  const output = new Map<string, Resolution>();
  const withName = references.filter(({ identity }) => identity.DeveloperName);
  const targets = await queryIn(
    context.target,
    'Group',
    ['Name', 'DeveloperName', 'Type'],
    'DeveloperName',
    withName.map(({ identity }) => formatSoqlValue('string', identity.DeveloperName) as string),
    context.signal,
  );
  withName.forEach(({ sourceId, identity }) => {
    const matches = targets.filter(
      (group) => normalizeMatchValue(group.DeveloperName) === normalizeMatchValue(identity.DeveloperName) && group.Type === identity.Type,
    );
    if (matches.length === 1) {
      output.set(sourceId, resolved(matches[0], 'match', 'DeveloperName'));
    }
  });
  return output;
}

async function matchRecordTypes(context: EngineContext, references: LedgerReference[]): Promise<Map<string, Resolution>> {
  const output = new Map<string, Resolution>();
  const withName = references.filter(({ identity }) => identity.DeveloperName);
  const targets = await queryIn(
    context.target,
    'RecordType',
    ['Name', 'DeveloperName', 'SobjectType', 'NamespacePrefix', 'IsActive'],
    'DeveloperName',
    withName.map(({ identity }) => formatSoqlValue('string', identity.DeveloperName) as string),
    context.signal,
  );
  for (const { sourceId, identity } of withName) {
    const match = targets.find(
      (recordType) =>
        recordType.DeveloperName === identity.DeveloperName &&
        recordType.SobjectType === identity.SobjectType &&
        (recordType.NamespacePrefix ?? null) === (identity.NamespacePrefix ?? null),
    );
    if (!match) {
      continue;
    }
    // A record type the running user cannot use is rejected on insert, so it does not count as a match
    const targetDescribe = await getDescribe(context, 'target', String(identity.SobjectType));
    const info = targetDescribe?.recordTypeInfos?.find(({ recordTypeId }) => recordTypeId === match.Id);
    if (match.IsActive !== false && (!info || info.available)) {
      output.set(sourceId, { ...resolved(match, 'match', 'DeveloperName'), state: 'resolved' });
    }
  }
  return output;
}

async function matchGeneric(
  context: EngineContext,
  sobject: string,
  policy: ReferencePolicy,
  references: LedgerReference[],
): Promise<Map<string, Resolution>> {
  const output = new Map<string, Resolution>();
  const targetDescribe = await getDescribe(context, 'target', sobject);
  if (!targetDescribe) {
    return output;
  }
  if (sobject === 'Pricebook2') {
    const standardReferences = references.filter(({ identity }) => identity.IsStandard === true);
    if (standardReferences.length) {
      const standardPricebooks: SfRecord[] = [];
      await context.target.queryPages('SELECT Id, Name FROM Pricebook2 WHERE IsStandard = true', async (records) => {
        standardPricebooks.push(...records);
      });
      const [standard] = standardPricebooks;
      if (standard) {
        standardReferences.forEach(({ sourceId }) => output.set(sourceId, resolved(standard, 'match', 'IsStandard')));
      }
    }
  }
  const nameField = getNameField(targetDescribe);
  const matchFields = (policy.matchFields.length ? policy.matchFields : nameField ? [nameField] : []).filter((fieldName) =>
    targetDescribe.fields.some(({ name, filterable }) => name === fieldName && filterable),
  );
  if (!matchFields.length) {
    return output;
  }
  const [firstField] = matchFields;
  const firstFieldType = targetDescribe.fields.find(({ name }) => name === firstField)?.type ?? 'string';
  const getKey = (record: Record<string, unknown>) => {
    const parts = matchFields.map((fieldName) => normalizeMatchValue(record[fieldName]));
    return parts.some((part) => part === null) ? null : parts.join('\u0001');
  };
  const remaining = references.filter(({ sourceId, identity }) => !output.has(sourceId) && getKey(identity));
  const values = remaining
    .map(({ identity }) => formatSoqlValue(firstFieldType, identity[firstField]))
    .filter((value): value is string => !!value);
  const targetsByKey = new Map<string, SfRecord[]>();
  (await queryIn(context.target, sobject, [...matchFields, ...(nameField ? [nameField] : [])], firstField, values, context.signal)).forEach(
    (target) => {
      const key = getKey(target);
      if (key) {
        targetsByKey.set(key, [...(targetsByKey.get(key) ?? []), target]);
      }
    },
  );
  remaining.forEach(({ sourceId, identity }) => {
    const matches = targetsByKey.get(getKey(identity) as string) ?? [];
    if (matches.length === 1) {
      output.set(sourceId, resolved(matches[0], 'match', matchFields.join(' + '), nameField ?? 'Id'));
    } else if (matches.length > 1) {
      output.set(sourceId, {
        targetId: null,
        method: 'none',
        state: 'ambiguous',
        candidateTargetIds: matches.map(({ Id }) => Id).slice(0, 20),
      });
    }
  });
  return output;
}

/** Reads what identifies each referenced record from the source org, so it can be found in the target */
async function loadIdentities(context: EngineContext, sobject: string, policy: ReferencePolicy, references: LedgerReference[]) {
  const missing = references.filter(({ identity }) => !Object.keys(identity).length);
  if (!context.source || !missing.length) {
    return;
  }
  const sourceDescribe = await getDescribe(context, 'source', sobject);
  if (!sourceDescribe?.queryable) {
    return;
  }
  const nameField = getNameField(sourceDescribe);
  const available = new Set(sourceDescribe.fields.map(({ name }) => name));
  const fields = Array.from(
    new Set([...(IDENTITY_FIELDS[sobject] ?? []), ...(nameField ? [nameField] : []), ...policy.matchFields]),
  ).filter((fieldName) => available.has(fieldName));
  const byId = new Map(
    (
      await queryIn(
        context.source,
        sobject,
        fields,
        'Id',
        missing.map(({ sourceId }) => quoteSoqlValue(sourceId)),
        context.signal,
      )
    ).map((record) => [record.Id as string, record]),
  );
  missing.forEach((reference) => {
    const { Id: _id, ...identity } = byId.get(reference.sourceId) ?? {};
    reference.identity = identity;
  });
}

/**
 * Finds the target record for everything the migrated records look up to but that is not migrated itself: users,
 * queues, record types and any other object. Rows the user set by hand are left alone.
 */
export async function runResolveReferences(context: EngineContext, onlyObjects?: string[]): Promise<void> {
  const { ledger, target, recipe } = context;
  const objects = Object.keys(await ledger.listReferenceObjects()).filter((sobject) => !onlyObjects || onlyObjects.includes(sobject));

  for (const sobject of objects) {
    const policy = getReferencePolicy(recipe, sobject);
    const targetDescribe = sobject === 'Unknown' ? null : await getDescribe(context, 'target', sobject);
    let sameIdTried = 0;
    let sameIdHits = 0;
    let done = 0;

    await ledger.iterateReferences(
      { sobject },
      async (page) => {
        checkpoint(context);
        const references = page.filter(({ method }) => method !== 'override');
        if (!references.length) {
          return;
        }
        await loadIdentities(context, sobject, policy, references);
        const resolutions = new Map<string, Resolution>();
        if (targetDescribe?.queryable) {
          for (const method of policy.methods) {
            const remaining = references.filter(({ sourceId }) => !resolutions.get(sourceId)?.targetId);
            if (!remaining.length) {
              break;
            }
            if (method === 'sameId') {
              if (sameIdTried >= SAME_ID_GIVE_UP_AFTER && !sameIdHits) {
                continue;
              }
              const nameField = getNameField(targetDescribe);
              const fields = [
                ...(nameField ? [nameField] : []),
                ...(sobject === 'User' || sobject === 'RecordType' ? ['IsActive'] : []),
                ...(sobject === 'RecordType' ? ['SobjectType'] : []),
              ];
              const found = await queryIn(
                target,
                sobject,
                fields,
                'Id',
                remaining.map(({ sourceId }) => quoteSoqlValue(sourceId)),
                context.signal,
              ).catch(() => []);
              sameIdTried += remaining.length;
              sameIdHits += found.length;
              for (const record of found) {
                if (sobject === 'RecordType') {
                  // Same rule as matching by name: a record type the running user cannot use is rejected on insert
                  const objectDescribe = await getDescribe(context, 'target', String(record.SobjectType));
                  const info = objectDescribe?.recordTypeInfos?.find(({ recordTypeId }) => recordTypeId === record.Id);
                  if (record.IsActive === false || (info && !info.available)) {
                    continue;
                  }
                }
                resolutions.set(record.Id, resolved(record, 'sameId', 'Id', nameField ?? 'Id'));
              }
            } else {
              const matcher =
                sobject === 'User'
                  ? matchUsers(context, remaining)
                  : sobject === 'Group'
                    ? matchGroups(context, remaining)
                    : sobject === 'RecordType'
                      ? matchRecordTypes(context, remaining)
                      : matchGeneric(context, sobject, policy, remaining);
              (await matcher).forEach((resolution, sourceId) => resolutions.set(sourceId, resolution));
            }
          }
        }
        await ledger.putReferences(
          references.map((reference) => ({
            ...reference,
            targetLabel: undefined,
            matchedBy: undefined,
            candidateTargetIds: undefined,
            ...(resolutions.get(reference.sourceId) ?? { targetId: null, method: 'none', state: 'unresolved' }),
          })),
        );
        done += page.length;
        context.progress({ step: 'resolve', sobject, done });
      },
      1000,
    );
  }
}
