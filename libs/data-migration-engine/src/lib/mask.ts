import type { Field } from '@jetstream/types';
import type { MaskKind, MaskRule, ObjectPlan, PendingMasks, SfRecord } from './types';

type MaskedField = Pick<Field, 'name' | 'type'>;
/** What the target org says about a field, which decides the values it accepts */
type MaskTarget = Pick<Field, 'nillable' | 'length' | 'unique' | 'externalId' | 'picklistValues' | 'restrictedPicklist'>;

/** Field types whose values are replaced when contact details are masked */
export const CONTACT_MASKS: Partial<Record<Field['type'], MaskKind>> = { email: 'fakeEmail', phone: 'fakePhone' };
/** Kinds that give values a field of the type can hold. Types that are not listed cannot be masked. */
const MASKS_BY_TYPE: Partial<Record<Field['type'], MaskKind[]>> = {
  email: ['fakeEmail', 'invalidEmail', 'constant', 'blank'],
  phone: ['fakePhone', 'constant', 'blank'],
  string: ['fakeName', 'fakeEmail', 'fakePhone', 'scramble', 'constant', 'blank'],
  textarea: ['scramble', 'constant', 'blank'],
  encryptedstring: ['scramble', 'constant', 'blank'],
  url: ['constant', 'blank'],
  combobox: ['constant', 'blank'],
  picklist: ['constant', 'blank'],
  multipicklist: ['constant', 'blank'],
  int: ['blank'],
  double: ['blank'],
  currency: ['blank'],
  percent: ['blank'],
  date: ['blank'],
  datetime: ['blank'],
  time: ['blank'],
};
/** The longest value a kind can give, whatever the original is */
const MAX_MASK_LENGTH: Partial<Record<MaskKind, number>> = { fakeEmail: 34, fakeName: 14, fakePhone: 14 };
/** Kinds that give different values for different originals, which a unique field needs */
const DISTINCT_MASKS = new Set<MaskKind>(['fakeEmail', 'invalidEmail', 'blank']);
/**
 * Kinds whose values can only have been written by a migration that masked the same original, so a target record that
 * has one is the right record. Any other replacement can be the real value of somebody else.
 */
const MATCHABLE_MASKS = new Set<MaskKind>(['fakeEmail']);
const NAME_FIELD = 'Name';
const NAME_PART_FIELDS = ['FirstName', 'MiddleName', 'LastName', 'Suffix'];

const FIRST_NAMES = [
  'Alex',
  'Sam',
  'Jordan',
  'Taylor',
  'Morgan',
  'Casey',
  'Riley',
  'Jamie',
  'Avery',
  'Quinn',
  'Drew',
  'Reese',
  'Skyler',
  'Rowan',
  'Emery',
  'Finley',
];
const LAST_NAMES = [
  'Rivera',
  'Bennett',
  'Hayes',
  'Brooks',
  'Foster',
  'Sutton',
  'Ellis',
  'Parker',
  'Reed',
  'Morgan',
  'Hale',
  'Lane',
  'Cole',
  'Shaw',
  'Wells',
  'Frost',
];

/** FNV-1a. The same input always gives the same output, so a masked value stays consistent between runs and objects. */
export function hashText(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Everything but punctuation and blanks, in any script: letters, digits, accents of their own, emoji */
const SCRAMBLED_CHARS = /[^\p{P}\p{Z}\s$+<=>^`|~]/gu;

/**
 * Replaces letters with other Latin letters and digits with other digits, keeping case and punctuation. The result is
 * never longer than the original, and no character stays the way it was.
 */
function scramble(value: string): string {
  let seed = hashText(value);
  const pick = (first: string, count: number, char: string) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const start = first.charCodeAt(0);
    const current = char.charCodeAt(0) - start;
    const isInRange = char.length === 1 && current >= 0 && current < count;
    // The lowest bits of this generator repeat quickly
    const random = seed >>> 16;
    return String.fromCharCode(start + (isInRange ? (current + 1 + (random % (count - 1))) % count : random % count));
  };
  const replaceChar = (char: string) => {
    if (/\p{N}/u.test(char)) {
      return pick('0', 10, char);
    }
    return char === char.toLowerCase() ? pick('a', 26, char) : pick('A', 26, char);
  };
  const scrambled = value.replace(SCRAMBLED_CHARS, replaceChar);
  // Nothing but punctuation
  return scrambled === value ? value.replace(/\S/gu, replaceChar) : scrambled;
}

/** Two passes over the text, so that two different values practically never get the same replacement */
function getToken(text: string) {
  // The second text starts differently: with only another end, two texts with the same first hash would share the second
  return `${hashText(text).toString(36)}${hashText(`#${text}`).toString(36)}`;
}

/** The kinds that give valid values for a field. Without a target field it is only kept on this device. */
export function getMaskKinds({ type }: MaskedField, target?: MaskTarget | null): MaskKind[] {
  return (MASKS_BY_TYPE[type] ?? []).filter((kind) => {
    if (!target) {
      return true;
    }
    if (kind === 'blank') {
      return target.nillable;
    }
    const isTooLong = !!target.length && (MAX_MASK_LENGTH[kind] ?? 0) > target.length;
    return !isTooLong && (!(target.unique || target.externalId) || DISTINCT_MASKS.has(kind));
  });
}

/** Why a mask cannot be used for a field, or null */
export function getMaskProblem({ kind, value }: MaskRule, field: MaskedField | undefined, target?: MaskTarget | null): string | null {
  if (kind === 'none') {
    return null;
  }
  if (!field) {
    return 'is masked but does not exist in the source org';
  }
  if (!MASKS_BY_TYPE[field.type]) {
    return 'cannot be masked because of its type. Exclude the field instead';
  }
  if (!getMaskKinds(field, target).includes(kind)) {
    return kind === 'blank'
      ? 'is required, so it cannot be masked with a blank value'
      : 'is masked in a way that gives values the field does not accept';
  }
  return kind === 'constant' ? getConstantProblem(value ?? '', field, target) : null;
}

function getConstantProblem(value: string, { type }: MaskedField, target?: MaskTarget | null): string | null {
  if (!value.trim()) {
    return 'is masked but has no replacement value';
  }
  if (type === 'email' && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;.]+$/.test(value.trim())) {
    return 'is masked with a value that is not an email address';
  }
  if (target?.length && value.length > target.length) {
    return `is masked with a value longer than ${target.length.toLocaleString()} characters`;
  }
  const values = type === 'multipicklist' ? value.split(';') : [value];
  if (
    target?.restrictedPicklist &&
    !values.every((item) => target.picklistValues?.some((option) => option.active && option.value === item))
  ) {
    return 'is masked with a value that is not in the picklist of the target org';
  }
  return null;
}

/**
 * The masks that apply to an object: the ones chosen per field, and those of `maskContactDetails` for the fields
 * without a choice of their own. Field names are spelled as in the org.
 */
export function getEffectiveMasks(fields: MaskedField[], masks: MaskRule[], maskContactDetails: boolean): MaskRule[] {
  const names = new Map(fields.map(({ name }) => [name.toLowerCase(), name]));
  const chosen = masks.map((rule) => ({ ...rule, field: names.get(rule.field.toLowerCase()) ?? rule.field }));
  const chosenFields = new Set(chosen.map(({ field }) => field));
  const contactMasks = maskContactDetails
    ? fields.flatMap(({ name, type }): MaskRule[] => {
        const kind = CONTACT_MASKS[type];
        return kind && !chosenFields.has(name) ? [{ field: name, kind }] : [];
      })
    : [];
  return [...chosen.filter(({ kind }) => kind !== 'none'), ...contactMasks];
}

/** The fields the full name of a person is made of. Empty for objects whose name is a field of its own. */
export function getNameParts(fields: Pick<Field, 'name'>[]): string[] {
  const names = new Set(fields.map(({ name }) => name));
  return [NAME_FIELD, 'FirstName', 'LastName'].every((name) => names.has(name)) ? NAME_PART_FIELDS.filter((name) => names.has(name)) : [];
}

/** Every field whose stored value is not the original one, with the name that is made of masked parts */
export function getMaskedFields({ fields }: { fields: MaskedField[] }, masks: MaskRule[]): Set<string> {
  const masked = new Set(masks.map(({ field }) => field));
  // Also for accounts: most are businesses, whose name is a field of its own, but it cannot be told which ones
  if (getNameParts(fields).some((part) => masked.has(part))) {
    masked.add(NAME_FIELD);
  }
  return masked;
}

/** Whether target records found by the masked value of this field are sure to be the right ones */
export function isMaskSafeToMatch(field: string, masks: MaskRule[]): boolean {
  const rule = masks.find((mask) => mask.field === field);
  return !!rule && rule.kind !== 'none' && MATCHABLE_MASKS.has(rule.kind);
}

export function maskValue(rule: MaskRule, value: unknown): unknown {
  if (rule.kind === 'constant') {
    return rule.value ?? '';
  }
  if (rule.kind === 'blank') {
    return null;
  }
  if (value === null || value === undefined || value === '') {
    return value;
  }
  const text = String(value);
  const lower = text.toLowerCase();
  const hash = hashText(lower);
  switch (rule.kind) {
    case 'invalidEmail': {
      const invalid = text.endsWith('.invalid') ? text : `${text}.invalid`;
      // Salesforce email fields hold 80 characters
      return invalid.length > 80 ? `user${getToken(lower)}@example.invalid` : invalid;
    }
    case 'fakeEmail':
      return `user${getToken(lower)}@example.invalid`;
    case 'fakeName': {
      // The next one in the list for somebody who already has the name
      const pick = (names: string[], index: number, prefix = '') =>
        [0, 1].map((offset) => `${prefix}${names[(index + offset) % names.length]}`).find((name) => name.toLowerCase() !== lower) as string;
      if (NAME_PART_FIELDS.includes(rule.field)) {
        return rule.field === 'LastName' ? pick(LAST_NAMES, hash >>> 8) : pick(FIRST_NAMES, hash);
      }
      return pick(LAST_NAMES, hash >>> 8, `${FIRST_NAMES[hash % FIRST_NAMES.length]} `);
    }
    case 'fakePhone':
      // 555-0100 to 555-0199 are reserved for made-up numbers in every area code
      return `(${200 + ((hash >>> 7) % 800)}) 555-01${String(hash % 100).padStart(2, '0')}`;
    case 'scramble':
      return scramble(text);
    default:
      return value;
  }
}

/** Applied while staging, so unmasked values never reach the user's disk */
export function applyMasks(rules: MaskRule[], record: SfRecord) {
  rules.forEach((rule) => {
    // The Id is what ties a staged record to its ledger row and to the records that point at it
    if (rule.field !== 'Id' && rule.field in record) {
      record[rule.field] = maskValue(rule, record[rule.field]);
    }
  });
}

/** Whether the name of a record is a field of its own although the object has name parts, as for a business account */
function hasOwnName(sobject: string, nameParts: string[], record: SfRecord) {
  if (sobject !== 'Account' || record.IsPersonAccount === true) {
    return false;
  }
  // A package can lack the column. Only person accounts have a value in one of the parts.
  return record.IsPersonAccount === false || !nameParts.some((part) => record[part]);
}

/**
 * Everything that happens to a record before it is stored. A full name is put together again from its masked parts. An
 * account that is not a person account has a name of its own, which stays.
 */
export function maskRecord(sobject: string, { masks, composedFields, appliedBefore }: PendingMasks, record: SfRecord) {
  const ownNames = new Set(
    Object.entries(composedFields)
      .filter(([, parts]) => hasOwnName(sobject, parts, record))
      .map(([field]) => field),
  );
  applyMasks(
    masks.filter(({ field }) => !composedFields[field]),
    record,
  );
  Object.entries(composedFields).forEach(([field, parts]) => {
    if (!ownNames.has(field)) {
      record[field] =
        parts
          .map((part) => record[part])
          .filter(Boolean)
          .join(' ') || null;
    }
  });
  applyMasks(
    masks.filter(({ field }) => composedFields[field] && !(ownNames.has(field) && appliedBefore?.includes(field))),
    record,
  );
}

/** The fields to ask the source org for. A full name is not among them when it holds what must not be stored. */
export function getRequestedFields({ queryFields, composedFields }: Pick<ObjectPlan, 'queryFields' | 'composedFields'>): string[] {
  // Business accounts still need theirs
  return queryFields.includes('IsPersonAccount') ? queryFields : queryFields.filter((field) => !composedFields[field]);
}
