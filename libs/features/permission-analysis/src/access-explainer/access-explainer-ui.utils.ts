import type { AccessExplanation, AccessQuestion, AccessTargetOption, SetupEntityQuestionType } from '@jetstream/feature/analysis-shared';
import type { DescribeGlobalSObjectResult, Field, ListItem } from '@jetstream/types';

export type QuestionType = AccessQuestion['type'];
/** Question types whose target is picked from a loaded list rather than from the object / field describes */
export type OptionQuestionType = 'system-permission' | SetupEntityQuestionType;

export interface TargetSelection {
  type: QuestionType;
  sobject: DescribeGlobalSObjectResult | null;
  field: Field | null;
  /** Remembered per type so switching back and forth does not lose the previous pick */
  optionByType: Partial<Record<OptionQuestionType, AccessTargetOption>>;
}

export const INITIAL_TARGET_SELECTION: TargetSelection = { type: 'object', sobject: null, field: null, optionByType: {} };

const QUESTION_TYPE_DESCRIPTIONS: Record<QuestionType, { label: string; description: string }> = {
  object: { label: 'Object', description: 'Read, create, edit, delete, view all, modify all' },
  field: { label: 'Field', description: 'Field-level security, including the object it depends on' },
  'system-permission': { label: 'System permission', description: 'Such as API Enabled or Modify All Data' },
  'apex-class': { label: 'Apex class', description: 'Apex class access' },
  'visualforce-page': { label: 'Visualforce page', description: 'Visualforce page access' },
  'custom-permission': { label: 'Custom permission', description: 'Custom permission assignment' },
};

export const QUESTION_TYPE_ITEMS: ListItem[] = Object.entries(QUESTION_TYPE_DESCRIPTIONS).map(([type, { label, description }]) => ({
  id: type,
  value: type,
  label,
  secondaryLabel: description,
  secondaryLabelOnNewLine: true,
}));

export function isQuestionType(value: string): value is QuestionType {
  return value in QUESTION_TYPE_DESCRIPTIONS;
}

export const OPTION_TYPE_LABELS: Record<OptionQuestionType, string> = {
  'system-permission': 'System permission',
  'apex-class': 'Apex class',
  'visualforce-page': 'Visualforce page',
  'custom-permission': 'Custom permission',
};

/** The same types with their article, for prompts such as "Choose an Apex class" */
export const OPTION_TYPE_PHRASES: Record<OptionQuestionType, string> = {
  'system-permission': 'a system permission',
  'apex-class': 'an Apex class',
  'visualforce-page': 'a Visualforce page',
  'custom-permission': 'a custom permission',
};

export function isOptionQuestionType(type: QuestionType): type is OptionQuestionType {
  return type !== 'object' && type !== 'field';
}

/** Null until every picker the selected type needs has a value */
export function buildQuestion({ type, sobject, field, optionByType }: TargetSelection): AccessQuestion | null {
  if (type === 'object') {
    return sobject ? { type, sobject: sobject.name } : null;
  }
  if (type === 'field') {
    return sobject && field ? { type, sobject: sobject.name, field: `${sobject.name}.${field.name}` } : null;
  }
  const option = optionByType[type];
  if (!option) {
    return null;
  }
  return type === 'system-permission'
    ? { type, permissionField: option.id, label: option.label }
    : { type, id: option.id, name: option.apiName };
}

/** What is still missing before an answer can be shown, phrased as the next thing to do */
export function getNextStep(hasUser: boolean, { type, sobject }: TargetSelection): string {
  if (!hasUser) {
    return 'Choose a user to get started.';
  }
  if (type === 'object' || (type === 'field' && !sobject)) {
    return 'Choose an object.';
  }
  if (type === 'field') {
    return 'Choose a field.';
  }
  return `Choose ${OPTION_TYPE_PHRASES[type]}.`;
}

function describeTarget(question: AccessQuestion): string {
  switch (question.type) {
    case 'object': {
      return `the ${question.sobject} object`;
    }
    case 'field': {
      return question.field;
    }
    case 'system-permission': {
      return `the "${question.label}" system permission`;
    }
    case 'apex-class': {
      return `Apex class ${question.name}`;
    }
    case 'visualforce-page': {
      return `Visualforce page ${question.name}`;
    }
    case 'custom-permission': {
      return `custom permission ${question.name}`;
    }
  }
}

export type AccessLevel = 'full' | 'partial' | 'none';

export function getAccessLevel({ outcomes }: Pick<AccessExplanation, 'outcomes'>): AccessLevel {
  const allowedCount = outcomes.filter(({ allowed }) => allowed).length;
  if (allowedCount === 0) {
    return 'none';
  }
  return allowedCount === outcomes.length ? 'full' : 'partial';
}

/** One-sentence answer shown at the top of the results */
export function getHeadline(explanation: Pick<AccessExplanation, 'question' | 'outcomes' | 'user'>): string {
  const { question, user } = explanation;
  const level = getAccessLevel(explanation);
  const target = describeTarget(question);
  if (question.type === 'system-permission' || question.type === 'custom-permission') {
    return `${user.name} ${level === 'full' ? 'has' : 'does not have'} ${target}`;
  }
  const access = { full: 'has full access to', partial: 'has partial access to', none: 'has no access to' }[level];
  return `${user.name} ${access} ${target}`;
}
