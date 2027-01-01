import type { DescribeGlobalSObjectResult, DescribeSObjectResult, Field } from '@jetstream/types';
import { getExtraQueryFields, getFieldExclusions, getHandlerWarnings, getSourceFilter } from './handlers';
import { getEffectiveMasks, getMaskedFields, getMaskProblem, getNameParts, isMaskSafeToMatch } from './mask';
import { flattenScope, getMatchFields, getObjectSettings, getScopeObjects } from './recipe';
import type {
  CompiledPlan,
  ConstantPlan,
  DroppedField,
  FieldPlan,
  FieldRole,
  MigrationRecipe,
  ObjectPlan,
  ObjectSettings,
  PlanProblem,
} from './types';

const UNCOPYABLE_FIELD_TYPES: Partial<Record<Field['type'], string>> = {
  address: 'Compound field. Its individual fields are copied instead.',
  location: 'Compound field. Its individual fields are copied instead.',
  base64: 'Binary fields are not supported',
  anyType: 'This field type is not supported',
  complexvalue: 'This field type is not supported',
};
/** As Setup names them. Types that are not listed read well enough as they are. */
const FIELD_TYPE_LABELS: Partial<Record<Field['type'], string>> = {
  boolean: 'Checkbox',
  combobox: 'Combobox',
  currency: 'Currency',
  date: 'Date',
  datetime: 'Date/Time',
  double: 'Number',
  email: 'Email',
  encryptedstring: 'Encrypted text',
  int: 'Integer',
  multipicklist: 'Multi-select picklist',
  percent: 'Percent',
  phone: 'Phone',
  picklist: 'Picklist',
  reference: 'Lookup',
  string: 'Text',
  textarea: 'Text area',
  time: 'Time',
  url: 'URL',
};
const AUDIT_FIELDS = new Set(['CreatedDate', 'CreatedById', 'LastModifiedDate', 'LastModifiedById']);
/** Objects that hold system bookkeeping rather than business data cannot be written by a migration */
const UNSUPPORTED_SUFFIXES = ['History', 'Share', 'Feed', 'ChangeEvent', 'Tag', '__kav', '__b', '__x', '__mdt', '__e'];
const UNSUPPORTED_OBJECTS = new Set(['User', 'Group', 'RecordType', 'Profile', 'UserRole', 'PermissionSet', 'Organization']);

/** Their content is binary, which is not copied, and Salesforce refuses them without it */
const FILE_OBJECTS = new Set([
  'Attachment',
  'Document',
  'ContentDocument',
  'ContentVersion',
  'ContentDocumentLink',
  'AttachedContentDocument',
  'CombinedAttachment',
  'ContentNote',
]);
/** How the values written to a record are chosen depends on what kind of write the settings allow */
const CREATING_MODES = new Set(['create', 'upsert', 'insertIfAbsent']);
const UPDATING_MODES = new Set(['upsert', 'update']);

export type DescribeMap = Record<string, DescribeSObjectResult>;

export function getUnsupportedReason(sobject: string): string | null {
  if (UNSUPPORTED_OBJECTS.has(sobject)) {
    return `${sobject} records are matched to the ones in the target org, they cannot be created by a migration`;
  }
  if (FILE_OBJECTS.has(sobject)) {
    return 'Files and attachments are not supported';
  }
  if (UNSUPPORTED_SUFFIXES.some((suffix) => sobject.endsWith(suffix))) {
    return `${sobject} holds system-managed data that cannot be written`;
  }
  return null;
}

export function getNameField(describe: DescribeSObjectResult): string | null {
  return describe.fields.find(({ nameField }) => nameField)?.name ?? null;
}

function getTypeLabel(type: Field['type']) {
  return FIELD_TYPE_LABELS[type] ?? type;
}

function getFieldRole(field: Field): FieldRole {
  if (field.name === 'RecordTypeId') {
    return 'recordType';
  }
  if (field.type === 'reference' && field.referenceTo?.length === 1 && field.referenceTo[0] === 'User') {
    return 'user';
  }
  if (field.type === 'reference') {
    return 'lookup';
  }
  return 'value';
}

/** The user chose not to copy this source field */
export function isFieldExcluded({ fields: { mode, names } }: Pick<ObjectSettings, 'fields'>, fieldName: string) {
  const isNamed = names.some((name) => name.toLowerCase() === fieldName.toLowerCase());
  return mode === 'only' ? !isNamed : isNamed;
}

/** The target rejects a new record without a value for this field */
export function isRequired({ createable, nillable, defaultedOnCreate, type }: Field) {
  return createable && !nillable && !defaultedOnCreate && type !== 'boolean';
}

/**
 * Checks the fixed values of an object against the target. They come from a recipe, which may have been written by
 * someone else, so nothing in them may address a record or reach a field the user would not expect.
 */
function buildConstants(
  sobject: string,
  settings: ObjectSettings,
  targetDescribe: DescribeSObjectResult,
): { constants: ConstantPlan[]; problems: PlanProblem[] } {
  const constants: ConstantPlan[] = [];
  const problems: PlanProblem[] = [];
  const seen = new Set<string>();
  Object.entries(settings.constants).forEach(([fieldName, value]) => {
    const fail = (message: string) => problems.push({ severity: 'error', sobject, field: fieldName, message });
    const key = fieldName.toLowerCase();
    const field = targetDescribe.fields.find(({ name }) => name.toLowerCase() === key);
    if (key === 'id' || !field) {
      fail(`${sobject}.${fieldName} is set to a fixed value but is not a field that can be written`);
    } else if (seen.has(key)) {
      fail(`${sobject}.${field.name} is set to a fixed value more than once`);
    } else if (!field.createable && !field.updateable) {
      fail(`${sobject}.${field.name} is set to a fixed value but is read-only in the target org`);
    } else if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      fail(`The fixed value of ${sobject}.${field.name} must be text, a number, or true or false`);
    } else {
      constants.push({
        target: field.name,
        type: field.type,
        createable: field.createable,
        updateable: field.updateable,
        value: value as ConstantPlan['value'],
      });
    }
    seen.add(key);
  });
  return { constants, problems };
}

/**
 * Decides which source fields are copied and how each one is treated. A field is copied when the target has the
 * field it maps to, with the same type, and that field can be set on create or changed on update.
 */
export function buildFieldPlans(
  sourceDescribe: DescribeSObjectResult,
  targetDescribe: DescribeSObjectResult,
  recipe: MigrationRecipe,
  /** Keeps the fields the user excluded, which gives everything that could be copied */
  ignoreUserChoice = false,
): { fields: FieldPlan[]; dropped: DroppedField[] } {
  const settings = getObjectSettings(recipe, sourceDescribe.name);
  const exclusions = getFieldExclusions(sourceDescribe.name, new Set(getScopeObjects(recipe)), sourceDescribe);
  const targetFields = new Map(targetDescribe.fields.map((field) => [field.name.toLowerCase(), field]));
  const chosen = new Set(settings.fields.names.map((name) => name.toLowerCase()));
  const fields: FieldPlan[] = [];
  const dropped: DroppedField[] = [];

  sourceDescribe.fields.forEach((field) => {
    if (field.name === 'Id') {
      return;
    }
    const drop = (reason: string) => dropped.push({ field: field.name, label: field.label, reason });
    const isChosen = chosen.has(field.name.toLowerCase());
    if (!ignoreUserChoice && (settings.fields.mode === 'only' ? !isChosen : isChosen)) {
      drop('Excluded by you');
      return;
    }
    const targetName = settings.fieldMap[field.name] ?? field.name;
    const targetField = targetFields.get(targetName.toLowerCase());
    const isAudit = AUDIT_FIELDS.has(field.name);
    if (isAudit && !(recipe.options.preserveAuditFields && targetField?.createable)) {
      return;
    }
    // Formulas, roll-ups and system fields are not reported as dropped unless the target could have taken them
    if (!field.createable && !field.updateable && !targetField?.createable) {
      return;
    }
    if (exclusions.has(field.name)) {
      drop(exclusions.get(field.name) as string);
      return;
    }
    const uncopyableReason = UNCOPYABLE_FIELD_TYPES[field.type];
    if (uncopyableReason) {
      drop(uncopyableReason);
      return;
    }
    if (!targetField) {
      drop(`Field ${targetName} does not exist in the target org, or you do not have access to it`);
      return;
    }
    if (!targetField.createable && !targetField.updateable) {
      drop('Field is read-only in the target org');
      return;
    }
    if (targetField.type !== field.type) {
      drop(`Field type differs (${getTypeLabel(field.type)} in the source, ${getTypeLabel(targetField.type)} in the target)`);
      return;
    }
    fields.push({
      source: field.name,
      target: targetField.name,
      label: field.label,
      type: field.type,
      role: getFieldRole(field),
      referenceTo: field.type === 'reference' ? (field.referenceTo ?? []) : [],
      createable: targetField.createable,
      updateable: targetField.updateable,
      deferrable: field.type === 'reference' && targetField.nillable && targetField.updateable,
      required: isRequired(targetField),
      clearable: targetField.nillable && targetField.updateable && field.name !== 'RecordTypeId',
      length: targetField.length ?? 0,
    });
  });

  return { fields, dropped };
}

/** Tarjan's algorithm. Returns the strongly connected components with dependencies before dependents. */
function stronglyConnectedComponents(nodes: string[], getDependencies: (node: string) => string[]): string[][] {
  let counter = 0;
  const index = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  const visit = (node: string) => {
    index.set(node, counter);
    lowLink.set(node, counter);
    counter++;
    stack.push(node);
    onStack.add(node);
    getDependencies(node).forEach((dependency) => {
      if (!index.has(dependency)) {
        visit(dependency);
        lowLink.set(node, Math.min(lowLink.get(node) as number, lowLink.get(dependency) as number));
      } else if (onStack.has(dependency)) {
        lowLink.set(node, Math.min(lowLink.get(node) as number, index.get(dependency) as number));
      }
    });
    if (lowLink.get(node) === index.get(node)) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop() as string;
        onStack.delete(member);
        component.push(member);
      } while (member !== node);
      components.push(component);
    }
  };

  nodes.forEach((node) => {
    if (!index.has(node)) {
      visit(node);
    }
  });
  return components;
}

/**
 * Orders the objects of one cycle. The object with the fewest lookups that must be filled on insert goes first;
 * lookups to objects written later are left empty and patched afterwards, which is only possible when they are
 * deferrable.
 */
function orderCycle(component: string[], objects: Record<string, ObjectPlan>, problems: PlanProblem[]): string[] {
  const remaining = new Set(component);
  const ordered: string[] = [];
  while (remaining.size) {
    const hardDependencies = (sobject: string) =>
      objects[sobject].dependsOn.filter(
        (edge) => (!edge.deferrable || edge.isMatchKey) && edge.sobject !== sobject && remaining.has(edge.sobject),
      );
    let [next] = Array.from(remaining).sort(
      (objectA, objectB) => hardDependencies(objectA).length - hardDependencies(objectB).length || objectA.localeCompare(objectB),
    );
    if (hardDependencies(next).length) {
      // Every remaining object needs another one first, so following those lookups always ends up in a circle. The
      // object it starts from may only lead to the circle without being part of it.
      const path = [next];
      let repeatedAt = -1;
      while (repeatedAt < 0) {
        const [edge] = hardDependencies(path[path.length - 1]);
        repeatedAt = path.indexOf(edge.sobject);
        path.push(edge.sobject);
      }
      const circle = path.slice(repeatedAt, -1);
      [next] = circle;
      const labels = circle.map((sobject) => objects[sobject].label);
      const lookups = circle.map((sobject) => `${sobject}.${hardDependencies(sobject)[0].field}`).join(', ');
      const isMatchedInCircle = circle.some((sobject) => hardDependencies(sobject)[0].isMatchKey);
      problems.push({
        severity: 'error',
        sobject: next,
        field: hardDependencies(next)[0].field,
        message: isMatchedInCircle
          ? `${labels.join(', ')} need each other to be written or matched first. Match on other fields, or exclude one of these lookups: ${lookups}.`
          : `${labels.join(', ')} require each other, so none of them can be created first. Remove one of these objects or exclude one of these lookups: ${lookups}.`,
      });
    }
    ordered.push(next);
    remaining.delete(next);
  }
  return ordered;
}

/**
 * Turns a recipe and the describe results of both orgs into the plan for a run: the objects in the order they are
 * written, what happens to every field, and anything that stops the run from starting.
 */
export function compilePlan(
  recipe: MigrationRecipe,
  sourceDescribes: DescribeMap,
  targetDescribes: DescribeMap,
  sourceGlobal: Pick<DescribeGlobalSObjectResult, 'name' | 'keyPrefix'>[],
  /** What was read from the source, once it has been. Fields outside of it have no values to copy. */
  readFields?: Record<string, string[]>,
): CompiledPlan {
  const problems: PlanProblem[] = [];
  const objects: Record<string, ObjectPlan> = {};
  const scopeObjects = getScopeObjects(recipe);
  const inScope = new Set(scopeObjects);
  const scopeNodes = flattenScope(recipe.roots);

  scopeObjects.forEach((sobject) => {
    const sourceDescribe = sourceDescribes[sobject];
    const targetDescribe = targetDescribes[sobject];
    const unsupported = getUnsupportedReason(sobject);
    if (unsupported) {
      problems.push({ severity: 'error', sobject, message: unsupported });
      return;
    }
    if (!sourceDescribe) {
      problems.push({ severity: 'error', sobject, message: `${sobject} does not exist in the source org` });
      return;
    }
    if (!targetDescribe) {
      problems.push({
        severity: 'error',
        sobject,
        message: `${sobject} does not exist in the target org, or you do not have access to it`,
      });
      return;
    }
    const settings = getObjectSettings(recipe, sobject);
    if (CREATING_MODES.has(settings.writeMode) && !targetDescribe.createable) {
      problems.push({ severity: 'error', sobject, message: `You cannot create ${sobject} records in the target org` });
    }
    if (UPDATING_MODES.has(settings.writeMode) && !targetDescribe.updateable) {
      problems.push({ severity: 'error', sobject, message: `You cannot edit ${sobject} records in the target org` });
    }
    if (settings.writeMode !== 'create' && !settings.matchKeys.length) {
      problems.push({
        severity: 'error',
        sobject,
        message: `${sobject} is set to match existing records but has nothing to match on. Choose how records are matched.`,
        code: 'MATCH_KEY_MISSING',
      });
    }
    const { constants, problems: constantProblems } = buildConstants(sobject, settings, targetDescribe);
    problems.push(...constantProblems);
    const constantTargets = new Set(constants.map(({ target }) => target));
    const wasRead = (fieldName: string) => !readFields?.[sobject] || readFields[sobject].includes(fieldName);
    const { fields: chosenFields, dropped } = buildFieldPlans(sourceDescribe, targetDescribe, recipe);
    const fields = chosenFields.filter(({ source, target, label }) => {
      const reason = constantTargets.has(target)
        ? 'Replaced by a fixed value'
        : wasRead(source)
          ? null
          : 'This field was not read from the source. Read the records again to copy it.';
      if (reason) {
        dropped.push({ field: source, label, reason });
      }
      return !reason;
    });
    const destinations = new Map<string, string>();
    fields.forEach(({ source, target }) => {
      if (destinations.has(target)) {
        problems.push({
          severity: 'error',
          sobject,
          field: source,
          message: `${sobject}.${destinations.get(target)} and ${sobject}.${source} are both copied to ${target}. Exclude one of them.`,
        });
      }
      destinations.set(target, source);
    });
    const { fields: candidateFields } = buildFieldPlans(sourceDescribe, targetDescribe, recipe, true);
    const matchFieldNames = new Set(settings.writeMode === 'create' ? [] : getMatchFields(settings));
    const copiedFieldNames = new Set(fields.map(({ source }) => source));
    const sourceFieldNames = new Set(sourceDescribe.fields.map(({ name }) => name));
    const nameField = getNameField(sourceDescribe);

    // Match keys left over from another action are not in use
    const usedMatchKeys = settings.writeMode === 'create' ? [] : settings.matchKeys;
    usedMatchKeys.forEach((matchKey) => {
      if (matchKey.kind !== 'fields') {
        return;
      }
      matchKey.fields.forEach((fieldName) => {
        const targetField = targetDescribe.fields.find(({ name }) => name === (settings.fieldMap[fieldName] ?? fieldName));
        if (!sourceFieldNames.has(fieldName) || !targetField) {
          problems.push({
            severity: 'error',
            sobject,
            field: fieldName,
            message: `${sobject}.${fieldName} is used to match records but does not exist in both orgs`,
          });
        } else if (!targetField.filterable) {
          problems.push({
            severity: 'error',
            sobject,
            field: fieldName,
            message: `${sobject}.${fieldName} cannot be used to match records because it cannot be filtered on`,
          });
        } else if (!copiedFieldNames.has(fieldName) && !constantTargets.has(targetField.name)) {
          // A field that is not copied is matched on its source value, which says nothing for a lookup and is not
          // there at all when the field was not read
          const isLookup = targetField.type === 'reference';
          if (isLookup || !wasRead(fieldName)) {
            problems.push({
              severity: 'error',
              sobject,
              field: fieldName,
              message: `${sobject}.${fieldName} is used to match records but ${isLookup ? 'is a lookup that is not copied' : 'was not read from the source'}, so no record would ever match. Include the field or match on another one.`,
            });
          }
        }
      });
    });

    const { maskContactDetails = false } = recipe.options;
    const masks = getEffectiveMasks(sourceDescribe.fields, settings.masks, maskContactDetails);
    if (settings.writeMode !== 'create') {
      const maskedFields = getMaskedFields(sourceDescribe, masks);
      Array.from(matchFieldNames)
        .filter((field) => maskedFields.has(field))
        .forEach((field) => {
          const isSafe = isMaskSafeToMatch(field, masks);
          problems.push({
            severity: isSafe ? 'warning' : 'error',
            sobject,
            field,
            message: isSafe
              ? `${sobject}.${field} is masked, so only records that were copied with the same mask before are found. Match on another field to avoid duplicates.`
              : `${sobject}.${field} is masked, so its new value could match an unrelated record in the target org. Match on another field or on the previous migration, or remove the mask.`,
          });
        });
    }

    // A field the user excluded is not read, so its values never reach this device or a package. The ones that are
    // needed anyway are listed with the reason in `dropped`.
    const queryFields = new Set<string>(['Id', ...fields.map(({ source }) => source)]);
    getExtraQueryFields(sobject)
      .filter((fieldName) => sourceFieldNames.has(fieldName))
      .forEach((fieldName) => queryFields.add(fieldName));
    if (nameField) {
      queryFields.add(nameField);
    }
    getMatchFields(settings)
      // Match fields left over from another action are not in use
      .filter((fieldName) => sourceFieldNames.has(fieldName) && (matchFieldNames.has(fieldName) || !isFieldExcluded(settings, fieldName)))
      .forEach((fieldName) => queryFields.add(fieldName));

    settings.masks.forEach((rule) => {
      const field = sourceDescribe.fields.find(({ name }) => name.toLowerCase() === rule.field.toLowerCase());
      if (field && !queryFields.has(field.name)) {
        return;
      }
      const targetField = fields.find(({ source }) => source === field?.name)?.target;
      const reason = getMaskProblem(
        rule,
        field,
        targetDescribe.fields.find(({ name }) => name === targetField),
      );
      if (reason) {
        // Once the values are stored, masked, Salesforce decides about each record
        problems.push({
          severity: readFields ? 'warning' : 'error',
          sobject,
          field: rule.field,
          message: `${sobject}.${rule.field} ${reason}.`,
        });
      }
    });

    const nameParts = getNameParts(sourceDescribe.fields);
    const isNameMasked = nameParts.some((part) => masks.some(({ field }) => field === part));
    const isNamePartLeftOut = nameParts.some(
      (part) => isFieldExcluded(settings, part) || constantTargets.has(settings.fieldMap[part] ?? part),
    );
    const composedFields: Record<string, string[]> =
      queryFields.has('Name') && (isNameMasked || (isNamePartLeftOut && !matchFieldNames.has('Name')))
        ? { Name: nameParts.filter((part) => queryFields.has(part)) }
        : {};

    getHandlerWarnings(sobject, inScope).forEach((message) => problems.push({ severity: 'warning', sobject, message }));
    const sourceFilter = getSourceFilter(sobject, sourceDescribe);
    if (sourceFilter) {
      problems.push({ severity: 'warning', sobject, message: sourceFilter.reason });
    }

    const nodes = scopeNodes.filter(({ node }) => node.sobject === sobject);
    const isOnlyChild = nodes.length > 0 && nodes.every(({ node }) => node.via.kind === 'child');
    const isBroughtAlong = recipe.references[sobject]?.mode === 'bringAlong';

    objects[sobject] = {
      sobject,
      sourceFilter: sourceFilter?.where,
      label: sourceDescribe.label,
      nameField,
      settings,
      fields,
      candidateFields,
      constants,
      masks,
      composedFields,
      scopeLookups:
        isOnlyChild && !isBroughtAlong && !recipe.options.writeOrphans
          ? Array.from(new Set(nodes.flatMap(({ node }) => (node.via.kind === 'child' ? [node.via.field] : []))))
          : [],
      dropped,
      queryFields: Array.from(queryFields),
      dependsOn: fields
        .filter(({ role }) => role === 'lookup')
        .flatMap((field) =>
          field.referenceTo
            .filter((referenced) => inScope.has(referenced))
            .map((referenced) => ({
              field: field.source,
              sobject: referenced,
              deferrable: field.deferrable,
              isMatchKey: matchFieldNames.has(field.source),
            })),
        ),
    };
  });

  // Lookups that reach a parent node are read even when they cannot be copied, because the parent is found through them
  scopeNodes.forEach(({ node, parent }) => {
    if (node.via.kind === 'parent' && parent && objects[parent.sobject]) {
      const field = node.via.field;
      if (!sourceDescribes[parent.sobject]?.fields.some(({ name }) => name === field)) {
        problems.push({
          severity: 'error',
          sobject: parent.sobject,
          field,
          message: `${parent.sobject}.${field} does not exist in the source org`,
          code: 'SELECTION',
        });
      } else if (!objects[parent.sobject].queryFields.includes(field)) {
        objects[parent.sobject].queryFields.push(field);
      }
    }
    if (node.via.kind === 'child' && objects[node.sobject]) {
      const field = node.via.field;
      if (!sourceDescribes[node.sobject]?.fields.some(({ name }) => name === field)) {
        problems.push({
          severity: 'error',
          sobject: node.sobject,
          field,
          message: `${node.sobject}.${field} does not exist in the source org`,
          code: 'SELECTION',
        });
      } else if (!objects[node.sobject].queryFields.includes(field)) {
        objects[node.sobject].queryFields.push(field);
      }
    }
  });

  Object.values(objects).forEach(({ sobject, settings, nameField, queryFields, composedFields, dropped }) => {
    const matchFields = settings.writeMode === 'create' ? [] : getMatchFields(settings);
    const nameParts = getNameParts(sourceDescribes[sobject].fields);
    dropped
      .filter(({ field }) => isFieldExcluded(settings, field))
      .forEach((droppedField) => {
        const { field } = droppedField;
        if (queryFields.includes(field)) {
          droppedField.stillRead = matchFields.includes(field)
            ? 'used to match records'
            : field === nameField
              ? 'used to show which record is which'
              : 'used to find related records';
        } else if (nameParts.includes(field) && matchFields.includes('Name') && !composedFields.Name) {
          droppedField.stillRead = 'part of the name, which is used to match records';
        }
      });
  });

  const plannedObjects = Object.keys(objects).sort();
  const components = stronglyConnectedComponents(plannedObjects, (sobject) =>
    objects[sobject].dependsOn.map((edge) => edge.sobject).filter((dependency) => dependency !== sobject && objects[dependency]),
  );
  const order = components.flatMap((component) => (component.length === 1 ? component : orderCycle(component, objects, problems)));

  const keyPrefixes: Record<string, string> = {};
  sourceGlobal.forEach(({ name, keyPrefix }) => {
    // Some objects share a prefix with a system object; the one being migrated is the one meant
    if (keyPrefix && !inScope.has(keyPrefixes[keyPrefix])) {
      keyPrefixes[keyPrefix] = name;
    }
  });

  return { order, objects, problems, keyPrefixes };
}
