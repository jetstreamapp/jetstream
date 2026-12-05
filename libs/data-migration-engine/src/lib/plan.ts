import type { DescribeGlobalSObjectResult, DescribeSObjectResult, Field } from '@jetstream/types';
import { getFieldExclusions, getHandlerWarnings, getSourceFilter } from './handlers';
import { flattenScope, getObjectSettings, getScopeObjects } from './recipe';
import type { CompiledPlan, DroppedField, FieldPlan, FieldRole, MigrationRecipe, ObjectPlan, PlanProblem } from './types';

const UNCOPYABLE_FIELD_TYPES = new Set(['address', 'location', 'base64', 'anyType', 'complexvalue']);
const AUDIT_FIELDS = new Set(['CreatedDate', 'CreatedById', 'LastModifiedDate', 'LastModifiedById']);
/** Objects that hold system bookkeeping rather than business data cannot be written by a migration */
const UNSUPPORTED_SUFFIXES = ['History', 'Share', 'Feed', 'ChangeEvent', 'Tag', '__kav', '__b', '__x', '__mdt', '__e'];
const UNSUPPORTED_OBJECTS = new Set(['User', 'Group', 'RecordType', 'Profile', 'UserRole', 'PermissionSet', 'Organization']);

export type DescribeMap = Record<string, DescribeSObjectResult>;

export function getUnsupportedReason(sobject: string): string | null {
  if (UNSUPPORTED_OBJECTS.has(sobject)) {
    return `${sobject} records are matched to the ones in the target org, they cannot be created by a migration`;
  }
  if (UNSUPPORTED_SUFFIXES.some((suffix) => sobject.endsWith(suffix))) {
    return `${sobject} holds system-managed data that cannot be written`;
  }
  return null;
}

export function getNameField(describe: DescribeSObjectResult): string | null {
  return describe.fields.find(({ nameField }) => nameField)?.name ?? null;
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
    if (UNCOPYABLE_FIELD_TYPES.has(field.type)) {
      drop('Compound and binary fields are not copied, their parts are');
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
      drop(`Field type differs (${field.type} in the source, ${targetField.type} in the target)`);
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
      required: targetField.createable && !targetField.nillable && !targetField.defaultedOnCreate && field.type !== 'boolean',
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
      objects[sobject].dependsOn.filter((edge) => !edge.deferrable && edge.sobject !== sobject && remaining.has(edge.sobject));
    const next = Array.from(remaining).sort(
      (objectA, objectB) => hardDependencies(objectA).length - hardDependencies(objectB).length || objectA.localeCompare(objectB),
    )[0];
    hardDependencies(next).forEach((edge) => {
      problems.push({
        severity: 'error',
        sobject: next,
        field: edge.field,
        message: `${next}.${edge.field} and ${edge.sobject} refer to each other and neither lookup can be left empty when the record is created. Remove one of the objects or exclude one of the fields.`,
      });
    });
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
): CompiledPlan {
  const problems: PlanProblem[] = [];
  const objects: Record<string, ObjectPlan> = {};
  const scopeObjects = getScopeObjects(recipe);
  const inScope = new Set(scopeObjects);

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
    if (settings.writeMode !== 'useExisting' && !targetDescribe.createable && !targetDescribe.updateable) {
      problems.push({ severity: 'error', sobject, message: `You cannot create or edit ${sobject} records in the target org` });
    }
    if (settings.writeMode !== 'create' && !settings.matchKeys.length) {
      problems.push({
        severity: 'error',
        sobject,
        message: `${sobject} is set to match existing records but has nothing to match on. Choose how records are matched.`,
      });
    }
    const { fields, dropped } = buildFieldPlans(sourceDescribe, targetDescribe, recipe);
    // Fields the user excluded are still read, so including one later does not need the records to be read again
    const { fields: stagedFields } = buildFieldPlans(sourceDescribe, targetDescribe, recipe, true);
    const copiedFieldNames = new Set(fields.map(({ source }) => source));
    const sourceFieldNames = new Set(sourceDescribe.fields.map(({ name }) => name));
    const nameField = getNameField(sourceDescribe);

    settings.matchKeys.forEach((matchKey) => {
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
        } else if (settings.writeMode !== 'create' && !copiedFieldNames.has(fieldName)) {
          // Records are matched on the values about to be written, and a field that is not copied has none
          problems.push({
            severity: 'error',
            sobject,
            field: fieldName,
            message: `${sobject}.${fieldName} is used to match records but is not copied to the target org, so no record would ever match. Include the field or match on another one.`,
          });
        }
      });
    });

    const queryFields = new Set<string>(['Id', ...stagedFields.map(({ source }) => source)]);
    if (nameField) {
      queryFields.add(nameField);
    }
    settings.matchKeys.forEach((matchKey) => {
      if (matchKey.kind === 'fields') {
        matchKey.fields.filter((fieldName) => sourceFieldNames.has(fieldName)).forEach((fieldName) => queryFields.add(fieldName));
      }
    });

    getHandlerWarnings(sobject, inScope).forEach((message) => problems.push({ severity: 'warning', sobject, message }));
    const sourceFilter = getSourceFilter(sobject, sourceDescribe);
    if (sourceFilter) {
      problems.push({ severity: 'warning', sobject, message: sourceFilter.reason });
    }

    objects[sobject] = {
      sobject,
      sourceFilter: sourceFilter?.where,
      label: sourceDescribe.label,
      nameField,
      settings,
      fields,
      stagedFields,
      dropped,
      queryFields: Array.from(queryFields),
      dependsOn: fields
        .filter(({ role }) => role === 'lookup')
        .flatMap((field) =>
          field.referenceTo
            .filter((referenced) => inScope.has(referenced))
            .map((referenced) => ({ field: field.source, sobject: referenced, deferrable: field.deferrable })),
        ),
    };
  });

  // Lookups that reach a parent node are read even when they cannot be copied, because the parent is found through them
  flattenScope(recipe.roots).forEach(({ node, parent }) => {
    if (node.via.kind === 'parent' && parent && objects[parent.sobject]) {
      const field = node.via.field;
      if (!sourceDescribes[parent.sobject]?.fields.some(({ name }) => name === field)) {
        problems.push({
          severity: 'error',
          sobject: parent.sobject,
          field,
          message: `${parent.sobject}.${field} does not exist in the source org`,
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
        });
      } else if (!objects[node.sobject].queryFields.includes(field)) {
        objects[node.sobject].queryFields.push(field);
      }
    }
  });

  const plannedObjects = Object.keys(objects).sort();
  const components = stronglyConnectedComponents(plannedObjects, (sobject) =>
    objects[sobject].dependsOn.map((edge) => edge.sobject).filter((dependency) => dependency !== sobject && objects[dependency]),
  );
  const order = components.flatMap((component) => (component.length === 1 ? component : orderCycle(component, objects, problems)));

  const keyPrefixes: Record<string, string> = {};
  sourceGlobal.forEach(({ name, keyPrefix }) => {
    if (keyPrefix) {
      keyPrefixes[keyPrefix] = name;
    }
  });

  return { order, objects, problems, keyPrefixes };
}
