import type { ObjectSettings } from '@jetstream/data-migration-engine';

/** What is done with one field. Exactly one of these applies at a time. */
export type FieldChoice =
  | { kind: 'copy' }
  | { kind: 'exclude' }
  /** Source value -> target value. Values that are not listed are copied as they are. */
  | { kind: 'replace'; values: Record<string, string> }
  | { kind: 'fixed'; value: unknown };

type FieldSettings = Pick<ObjectSettings, 'fields' | 'constants' | 'valueMap'>;

interface FieldNames {
  source: string;
  target: string;
}

const isSameName = (nameA: string, nameB: string) => nameA.toLowerCase() === nameB.toLowerCase();

function omitField<T>(values: Record<string, T>, fieldName: string): Record<string, T> {
  return Object.fromEntries(Object.entries(values).filter(([name]) => !isSameName(name, fieldName)));
}

/** Excludes fields or includes them again, in whichever way the recipe lists its fields */
export function setFieldsExcluded({ mode, names }: ObjectSettings['fields'], fieldNames: string[], excluded: boolean) {
  const others = names.filter((name) => !fieldNames.some((fieldName) => isSameName(name, fieldName)));
  // "All except" names the excluded fields, "only" names the copied ones
  const isNamed = mode === 'allExcept' ? excluded : !excluded;
  return { mode, names: isNamed ? [...others, ...fieldNames] : others };
}

export function getFieldChoice({ fields, constants, valueMap }: FieldSettings, { source, target }: FieldNames): FieldChoice {
  const fixed = Object.entries(constants).find(([name]) => isSameName(name, target));
  if (fixed) {
    return { kind: 'fixed', value: fixed[1] };
  }
  const isNamed = fields.names.some((name) => isSameName(name, source));
  if (fields.mode === 'allExcept' ? isNamed : !isNamed) {
    return { kind: 'exclude' };
  }
  const values = valueMap[source] ?? {};
  return Object.keys(values).length ? { kind: 'replace', values } : { kind: 'copy' };
}

/** The settings with this choice in place of whatever was set for the field before */
export function applyFieldChoice(settings: FieldSettings, { source, target }: FieldNames, choice: FieldChoice): FieldSettings {
  const constants = omitField(settings.constants, target);
  const valueMap = omitField(settings.valueMap, source);
  return {
    // A fixed value is written whether or not the field is copied, so that part stays as it was
    fields: choice.kind === 'fixed' ? settings.fields : setFieldsExcluded(settings.fields, [source], choice.kind === 'exclude'),
    constants: choice.kind === 'fixed' ? { ...constants, [target]: choice.value } : constants,
    valueMap: choice.kind === 'replace' && Object.keys(choice.values).length ? { ...valueMap, [source]: choice.values } : valueMap,
  };
}
