import type { MaskRule, SfRecord } from './types';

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

/** Replaces letters and digits with other letters and digits, keeping length, case and punctuation */
function scramble(value: string): string {
  let seed = hashText(value);
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  return value.replace(/[a-zA-Z0-9]/g, (char) => {
    if (/[0-9]/.test(char)) {
      return String(next() % 10);
    }
    const base = char === char.toLowerCase() ? 97 : 65;
    return String.fromCharCode(base + (next() % 26));
  });
}

/** Two passes over the text, so that two different values practically never get the same replacement */
function getToken(text: string) {
  return `${hashText(text).toString(36)}${hashText(`${text}#`).toString(36)}`;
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
  const hash = hashText(text.toLowerCase());
  switch (rule.kind) {
    case 'invalidEmail': {
      const invalid = text.endsWith('.invalid') ? text : `${text}.invalid`;
      // Salesforce email fields hold 80 characters
      return invalid.length > 80 ? `user${getToken(text.toLowerCase())}@example.invalid` : invalid;
    }
    case 'fakeEmail':
      return `user${getToken(text.toLowerCase())}@example.invalid`;
    case 'fakeName':
      return `${FIRST_NAMES[hash % FIRST_NAMES.length]} ${LAST_NAMES[(hash >>> 8) % LAST_NAMES.length]}`;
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
