import type { ObjectSettings } from '@jetstream/data-migration-engine';
import { applyFieldChoice, getFieldChoice, setFieldsExcluded, type FieldChoice } from '../migration-field-choice';

type Settings = Pick<ObjectSettings, 'fields' | 'constants' | 'valueMap'>;

const FIELD = { source: 'Old_Status__c', target: 'Status__c' };
const EMPTY: Settings = { fields: { mode: 'allExcept', names: ['Other__c'] }, constants: { Region__c: 'EU' }, valueMap: {} };
const CHOICES: FieldChoice[] = [
  { kind: 'copy' },
  { kind: 'exclude' },
  { kind: 'replace', values: { Old: 'New', Gone: '' } },
  { kind: 'fixed', value: 'New' },
];

describe('field choice', () => {
  it('reads back every choice, whatever was set before, and keeps the settings of other fields', () => {
    CHOICES.forEach((before) => {
      CHOICES.forEach((after) => {
        const settings = applyFieldChoice(applyFieldChoice(EMPTY, FIELD, before), FIELD, after);
        expect(getFieldChoice(settings, FIELD)).toEqual(after);
        expect(settings.fields.names).toContain('Other__c');
        expect(settings.constants).toMatchObject({ Region__c: 'EU' });
      });
    });
  });

  it('works for a recipe that lists the fields to copy', () => {
    const settings: Settings = { ...EMPTY, fields: { mode: 'only', names: ['Name'] } };
    expect(getFieldChoice(settings, FIELD)).toEqual({ kind: 'exclude' });
    const included = applyFieldChoice(settings, FIELD, { kind: 'copy' });
    expect(included.fields).toEqual({ mode: 'only', names: ['Name', 'Old_Status__c'] });
    expect(applyFieldChoice(included, FIELD, { kind: 'exclude' }).fields).toEqual(settings.fields);
  });

  it('finds fields whatever their case', () => {
    const settings: Settings = { ...EMPTY, constants: { STATUS__C: 'New' } };
    expect(getFieldChoice(settings, FIELD)).toEqual({ kind: 'fixed', value: 'New' });
    expect(applyFieldChoice(settings, FIELD, { kind: 'copy' }).constants).toEqual({});
    expect(setFieldsExcluded({ mode: 'allExcept', names: ['name'] }, ['Name'], false)).toEqual({ mode: 'allExcept', names: [] });
  });
});
