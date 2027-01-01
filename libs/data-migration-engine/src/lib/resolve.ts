import type { EngineContext } from './context';
import { checkpoint, getDescribe } from './context';
import { getEffectiveMasks, getMaskedFields, getNameParts } from './mask';
import { getNameField, isFieldExcluded } from './plan';
import { getObjectSettings, getReferencePolicy } from './recipe';
import { chunkValues, formatSoqlValue, looksLikeId, normalizeMatchValue, quoteSoqlValue, to15 } from './soql';
import type { LedgerReference, OrgClient, ReferencePolicy, SfRecord } from './types';

const USER_IDENTITY_FIELDS = ['Name', 'Username', 'Email', 'FederationIdentifier', 'EmployeeNumber', 'IsActive'];
const IDENTITY_FIELDS: Record<string, string[]> = {
  User: USER_IDENTITY_FIELDS,
  Group: ['Name', 'DeveloperName', 'Type'],
  RecordType: ['Name', 'DeveloperName', 'SobjectType', 'NamespacePrefix'],
  Pricebook2: ['Name', 'IsStandard'],
  PricebookEntry: ['Name', 'ProductCode', 'CurrencyIsoCode', 'Pricebook2Id'],
};
/** What identifies a user besides their name */
export const CONTACT_IDENTITY_FIELDS = ['Username', 'Email', 'FederationIdentifier', 'EmployeeNumber'];
/** Same-Id lookups stop for an object once this many references were tried without a single hit */
const SAME_ID_GIVE_UP_AFTER = 50;

/** The fields of an object that its own settings mask or exclude */
async function getOwnHiddenFields(context: EngineContext, sobject: string): Promise<Set<string>> {
  const { recipe } = context;
  const { maskContactDetails = false } = recipe.options;
  const settings = getObjectSettings(recipe, sobject);
  const isLimited = settings.fields.mode === 'only' || settings.fields.names.length > 0;
  const hidden = new Set(maskContactDetails && sobject === 'User' ? CONTACT_IDENTITY_FIELDS : []);
  if (sobject === 'Unknown' || !(maskContactDetails || settings.masks.length || isLimited)) {
    return hidden;
  }
  const describe = (await getDescribe(context, 'source', sobject)) ?? (await getDescribe(context, 'target', sobject));
  if (describe) {
    const nameField = getNameField(describe);
    getMaskedFields(describe, getEffectiveMasks(describe.fields, settings.masks, maskContactDetails)).forEach((field) => hidden.add(field));
    describe.fields
      // The name says which record is which, also when it is not copied
      .filter(({ name }) => name !== nameField && isFieldExcluded(settings, name))
      .forEach(({ name }) => hidden.add(name));
    if (nameField && getNameParts(describe.fields).some((part) => hidden.has(part))) {
      hidden.add(nameField);
    }
  }
  return hidden;
}

/** Fields that a person account and its contact have under the same name */
const SHARED_PERSON_FIELDS = new Set(['Name', 'FirstName', 'MiddleName', 'LastName', 'Suffix', 'Salutation', 'Phone', 'Fax']);

/** The field of a contact that has the same value as this field of its person account, or null */
function getPersonContactField(accountField: string): string | null {
  if (SHARED_PERSON_FIELDS.has(accountField)) {
    return accountField;
  }
  if (accountField.endsWith('__pc')) {
    return `${accountField.slice(0, -'__pc'.length)}__c`;
  }
  return accountField.startsWith('Person') ? accountField.slice('Person'.length) : null;
}

/** A person account and its contact are one person, so what is hidden of one must not be stored through the other */
async function getFieldsHiddenByPerson(context: EngineContext, sobject: string): Promise<string[]> {
  if (sobject !== 'Account' && sobject !== 'Contact') {
    return [];
  }
  const hidden = await getOwnHiddenFields(context, sobject === 'Account' ? 'Contact' : 'Account');
  if (!hidden.size) {
    return [];
  }
  const accounts = [await getDescribe(context, 'source', 'Account'), await getDescribe(context, 'target', 'Account')].filter(
    (describe) => !!describe,
  );
  const fieldNames = accounts.flatMap(({ fields }) => fields.map(({ name }) => name));
  // When the fields are not known the org may have person accounts
  if (accounts.length && !fieldNames.includes('IsPersonAccount')) {
    return [];
  }
  return sobject === 'Contact'
    ? Array.from(hidden).flatMap((field) => getPersonContactField(field) ?? [])
    : [...fieldNames, ...SHARED_PERSON_FIELDS].filter((field) => hidden.has(getPersonContactField(field) ?? ''));
}

/** Identifying values of a referenced record that are masked or excluded, so they must not be stored */
export async function getHiddenFields(context: EngineContext, sobject: string) {
  const hidden = new Set([...(await getOwnHiddenFields(context, sobject)), ...(await getFieldsHiddenByPerson(context, sobject))]);
  const target = hidden.size ? await getDescribe(context, 'target', sobject) : null;
  const targetNameField = target ? getNameField(target) : null;
  return { hidden, isNameHidden: !!targetNameField && hidden.has(targetNameField) };
}

/**
 * Gives references without the identifying values that are masked or excluded. They are read again from the source org
 * when the target record is looked for again. A reference with nothing to hide is returned as it is.
 */
export function createIdentityHider(context: EngineContext) {
  const hiddenFields = new Map<string, ReturnType<typeof getHiddenFields>>();
  return async (reference: LedgerReference): Promise<LedgerReference> => {
    const { sobject, identity, targetLabel } = reference;
    if (!hiddenFields.has(sobject)) {
      hiddenFields.set(sobject, getHiddenFields(context, sobject));
    }
    const { hidden, isNameHidden } = await (hiddenFields.get(sobject) as ReturnType<typeof getHiddenFields>);
    const isIdentityHidden = Object.keys(identity).some((field) => hidden.has(field));
    // The target record is the same one, also when it was chosen by hand, so its name would give the masked name away
    const isLabelHidden = isNameHidden && targetLabel !== undefined;
    if (!isIdentityHidden && !isLabelHidden) {
      return reference;
    }
    return {
      ...reference,
      ...(isIdentityHidden
        ? { identity: Object.fromEntries(Object.entries(identity).filter(([field]) => !hidden.has(field))), identityHidden: true }
        : {}),
      targetLabel: isLabelHidden ? undefined : targetLabel,
    };
  };
}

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
  const sourceSuffix = sourceSandboxName ? `.${sourceSandboxName.toLowerCase()}` : '';
  const base = sourceSuffix && lower.endsWith(sourceSuffix) ? lower.slice(0, -sourceSuffix.length) : lower;
  return Array.from(new Set([lower, ...(targetSandboxName ? [`${base}.${targetSandboxName.toLowerCase()}`] : []), base]));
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

async function readPricebooks(client: OrgClient, ids: string[], signal?: AbortSignal) {
  const pricebooks = await queryIn(
    client,
    'Pricebook2',
    ['Name', 'IsStandard'],
    'Id',
    ids.map((id) => quoteSoqlValue(id)),
    signal,
  );
  return new Map(pricebooks.map((pricebook) => [pricebook.Id as string, pricebook]));
}

/**
 * The name of a price book entry is the name of its product, which every price book repeats. An entry is the same one
 * when it is for the same product, in the same price book and currency.
 */
async function matchPricebookEntries(context: EngineContext, references: LedgerReference[]): Promise<Map<string, Resolution>> {
  const output = new Map<string, Resolution>();
  const { target, signal } = context;
  const describe = await getDescribe(context, 'target', 'PricebookEntry');
  const fields = ['Name', 'ProductCode', 'CurrencyIsoCode', 'Pricebook2Id'].filter((fieldName) =>
    describe?.fields.some(({ name }) => name === fieldName),
  );
  // The product code when the source has one, otherwise the name. Whether the target has a code too makes no difference.
  const getProductField = ({ ProductCode }: SfRecord) => (normalizeMatchValue(ProductCode) ? 'ProductCode' : 'Name');
  const findBy = async (fieldName: 'ProductCode' | 'Name') =>
    fields.includes(fieldName)
      ? queryIn(
          target,
          'PricebookEntry',
          fields,
          fieldName,
          references
            .filter(({ identity }) => getProductField(identity) === fieldName)
            .map(({ identity }) => formatSoqlValue('string', identity[fieldName]))
            .filter((value): value is string => !!value),
          signal,
        )
      : [];
  // By Id, because one entry can be found by both fields
  const entries = Array.from(
    new Map([...(await findBy('ProductCode')), ...(await findBy('Name'))].map((entry) => [entry.Id as string, entry])).values(),
  );
  const pricebooks = await readPricebooks(target, Array.from(new Set(entries.map((entry) => entry.Pricebook2Id as string))), signal);
  references.forEach(({ sourceId, identity }) => {
    const productField = getProductField(identity);
    const product = normalizeMatchValue(identity[productField]);
    const matches = entries.filter((entry) => {
      const pricebook = pricebooks.get(entry.Pricebook2Id);
      const isSamePricebook =
        !!pricebook &&
        (identity.PricebookIsStandard === true
          ? pricebook.IsStandard === true
          : !!identity.PricebookName && normalizeMatchValue(pricebook.Name) === normalizeMatchValue(identity.PricebookName));
      const isSameCurrency = !identity.CurrencyIsoCode || !entry.CurrencyIsoCode || entry.CurrencyIsoCode === identity.CurrencyIsoCode;
      return !!product && isSamePricebook && isSameCurrency && normalizeMatchValue(entry[productField]) === product;
    });
    if (matches.length === 1) {
      output.set(sourceId, resolved(matches[0], 'match', 'Product + Price Book'));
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
  const matchFields = policy.matchFields.length ? policy.matchFields : nameField ? [nameField] : [];
  // Matching on the fields that are left would find records the user did not mean
  const canMatch = matchFields.every((fieldName) => targetDescribe.fields.some(({ name, filterable }) => name === fieldName && filterable));
  if (!matchFields.length || !canMatch) {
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
  if (!context.source) {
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
  // Also read again when the fields to match on were changed since
  const missing = references.filter(
    ({ identity, identityHidden }) =>
      identityHidden ||
      !Object.keys(identity).length ||
      policy.matchFields.some((fieldName) => available.has(fieldName) && !(fieldName in identity)),
  );
  if (!missing.length) {
    return;
  }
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
    ).map((record) => [to15(record.Id), record]),
  );
  missing.forEach((reference) => {
    const { Id: _id, ...identity } = byId.get(to15(reference.sourceId)) ?? {};
    reference.identity = { ...reference.identity, ...identity };
  });
  if (sobject === 'PricebookEntry') {
    const pricebookIds = missing.map(({ identity }) => identity.Pricebook2Id).filter((id): id is string => typeof id === 'string');
    const pricebooks = await readPricebooks(context.source, Array.from(new Set(pricebookIds)), context.signal);
    missing.forEach(({ identity }) => {
      const pricebook = pricebooks.get(identity.Pricebook2Id as string);
      identity.PricebookName = pricebook?.Name;
      identity.PricebookIsStandard = pricebook?.IsStandard;
    });
  }
}

/**
 * Records chosen by hand, typed into a package or found earlier that are not in the target. Writing their Id would only be
 * rejected once the records that use it are sent.
 */
export async function findLostOverrides(
  { target, signal }: EngineContext,
  sobject: string,
  overrides: Pick<LedgerReference, 'sourceId' | 'targetId'>[],
): Promise<Set<string>> {
  const chosen = overrides.flatMap(({ sourceId, targetId }) => (targetId ? [{ sourceId, targetId }] : []));
  if (!chosen.length || sobject === 'Unknown') {
    return new Set();
  }
  try {
    const found = await queryIn(
      target,
      sobject,
      [],
      'Id',
      chosen.map(({ targetId }) => quoteSoqlValue(targetId)),
      signal,
    );
    const existing = new Set(found.map(({ Id }) => to15(Id)));
    return new Set(chosen.filter(({ targetId }) => !existing.has(to15(targetId))).map(({ sourceId }) => sourceId));
  } catch (ex) {
    if (signal.aborted) {
      throw ex;
    }
    return new Set();
  }
}

/**
 * Without the source org, a record whose identifying values were masked cannot be looked for again. What was found
 * when they were still known stays, as long as the target record exists.
 */
async function findResultsToKeep(
  context: EngineContext,
  sobject: string,
  policy: ReferencePolicy,
  references: LedgerReference[],
  resolutions: Map<string, Resolution>,
): Promise<Set<string>> {
  if (context.source) {
    return new Set();
  }
  const kept = references.filter(({ sourceId, identity, identityHidden, state }) => {
    const isFullyKnown = policy.matchFields.length > 0 && policy.matchFields.every((fieldName) => fieldName in identity);
    return identityHidden && !isFullyKnown && state !== 'unresolved' && !resolutions.get(sourceId)?.targetId;
  });
  const lost = await findLostOverrides(context, sobject, kept);
  return new Set(kept.filter(({ sourceId }) => !lost.has(sourceId)).map(({ sourceId }) => sourceId));
}

/**
 * Finds the target record for everything the migrated records look up to but that is not migrated itself: users,
 * queues, record types and any other object. Rows the user set by hand are left alone. `onChange` is called before the
 * first result is stored that differs from what is known.
 */
export async function runResolveReferences(context: EngineContext, onlyObjects?: string[], onChange?: () => Promise<void>): Promise<void> {
  let hasChanged = false;
  const { ledger, target, recipe } = context;
  const hideIdentity = createIdentityHider(context);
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
        const lostOverrides = await findLostOverrides(
          context,
          sobject,
          page.filter(({ method }) => method === 'override'),
        );
        const references = page.filter(({ method, sourceId }) => method !== 'override' || lostOverrides.has(sourceId));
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
                remaining.filter(({ sourceId }) => looksLikeId(sourceId)).map(({ sourceId }) => quoteSoqlValue(sourceId)),
                context.signal,
              ).catch((ex) => {
                if (context.signal.aborted) {
                  throw ex;
                }
                return [];
              });
              // Salesforce answers with 18 characters, a package may hold the 15 character form
              const sourceIds = new Map(remaining.map(({ sourceId }) => [to15(sourceId), sourceId]));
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
                resolutions.set(sourceIds.get(to15(record.Id)) ?? record.Id, resolved(record, 'sameId', 'Id', nameField ?? 'Id'));
              }
            } else {
              const matcher =
                sobject === 'User'
                  ? matchUsers(context, remaining)
                  : sobject === 'Group'
                    ? matchGroups(context, remaining)
                    : sobject === 'RecordType'
                      ? matchRecordTypes(context, remaining)
                      : sobject === 'PricebookEntry' && !policy.matchFields.length
                        ? matchPricebookEntries(context, remaining)
                        : matchGeneric(context, sobject, policy, remaining);
              (await matcher).forEach((resolution, sourceId) => resolutions.set(sourceId, resolution));
            }
          }
        }
        const keptIds = await findResultsToKeep(context, sobject, policy, references, resolutions);
        const updated = await Promise.all(
          references.map((reference) =>
            keptIds.has(reference.sourceId)
              ? reference
              : hideIdentity({
                  ...reference,
                  targetLabel: undefined,
                  matchedBy: undefined,
                  candidateTargetIds: undefined,
                  ...(resolutions.get(reference.sourceId) ?? { targetId: null, method: 'none', state: 'unresolved' }),
                }),
          ),
        );
        const isChanged = ({ targetId, state }: LedgerReference, i: number) =>
          to15(targetId ?? '') !== to15(references[i].targetId ?? '') || state !== references[i].state;
        if (!hasChanged && updated.some(isChanged)) {
          hasChanged = true;
          await onChange?.();
        }
        await ledger.putReferences(updated);
        done += page.length;
        context.progress({ step: 'resolve', sobject, done });
      },
      1000,
    );
  }
}
