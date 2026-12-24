import { describe, expect, it } from 'vitest';
import { getAssignmentRuleSetupUrl, normalizeAssignmentRules } from '../assignment-rule-details';

describe('normalizeAssignmentRules', () => {
  it('normalizes a single rule, entry and criteria that were not parsed as arrays', () => {
    expect(
      normalizeAssignmentRules([
        {
          fullName: 'Lead',
          assignmentRule: {
            fullName: 'Lead Assignment',
            ruleEntry: {
              assignedTo: 'Fancy_Q',
              assignedToType: 'Queue',
              criteriaItems: { field: 'Lead.FirstName', operation: 'notContain', value: 'test' },
              template: 'unfiled$public/New_Lead',
            },
          },
        },
      ]),
    ).toEqual([
      {
        name: 'Lead Assignment',
        entries: [
          {
            criteria: ['Lead.FirstName does not contain test'],
            filterLogic: null,
            formula: null,
            assignedTo: 'Fancy_Q',
            assignedToType: 'Queue',
            emailTemplate: 'unfiled$public/New_Lead',
          },
        ],
      },
    ]);
  });

  it('keeps the order of rules, entries and criteria along with the filter logic', () => {
    const rules = normalizeAssignmentRules([
      {
        assignmentRule: [
          {
            fullName: 'Second alphabetically',
            ruleEntry: [
              {
                assignedTo: 'first@example.com',
                booleanFilter: '1 OR 2',
                criteriaItems: [
                  { field: 'Case.Origin', operation: 'equals', value: 'Web' },
                  { field: 'Case.Priority', operation: 'equals', value: 'High' },
                ],
              },
              { assignedTo: 'second@example.com' },
            ],
          },
          { fullName: 'First alphabetically' },
        ],
      },
    ]);

    expect(rules.map(({ name }) => name)).toEqual(['Second alphabetically', 'First alphabetically']);
    expect(rules[0].entries.map(({ assignedTo }) => assignedTo)).toEqual(['first@example.com', 'second@example.com']);
    expect(rules[0].entries[0].criteria).toEqual(['Case.Origin equals Web', 'Case.Priority equals High']);
    expect(rules[0].entries[0].filterLogic).toBe('1 OR 2');
    expect(rules[1].entries).toEqual([]);
  });

  it('converts coerced booleans and numbers back to text, including falsy ones', () => {
    const [rule] = normalizeAssignmentRules([
      {
        assignmentRule: {
          fullName: 2024,
          ruleEntry: {
            booleanFilter: 1,
            criteriaItems: [
              { field: 'Lead.IsConverted', operation: 'equals', value: false },
              { field: 'Lead.NumberOfEmployees', operation: 'greaterThan', value: 0 },
            ],
          },
        },
      },
    ]);

    expect(rule.name).toBe('2024');
    expect(rule.entries[0].filterLogic).toBe('1');
    expect(rule.entries[0].criteria).toEqual(['Lead.IsConverted equals false', 'Lead.NumberOfEmployees is greater than 0']);
  });

  it('decodes XML entities in nested values', () => {
    const [rule] = normalizeAssignmentRules([
      { assignmentRule: { fullName: 'Sales &amp; Support', ruleEntry: { formula: 'AND(Amount__c &lt; 5, Name = &quot;A&quot;)' } } },
    ]);

    expect(rule.name).toBe('Sales & Support');
    expect(rule.entries[0].formula).toBe('AND(Amount__c < 5, Name = "A")');
  });

  it('describes blank values, field comparisons and unknown operations', () => {
    const [rule] = normalizeAssignmentRules([
      {
        assignmentRule: {
          fullName: 'Rule',
          ruleEntry: {
            criteriaItems: [
              { field: 'Lead.Email', operation: 'equals' },
              { field: 'Lead.City', operation: 'equals', valueField: 'Lead.State' },
              { field: 'Lead.City', operation: 'somethingNew', value: 'x' },
            ],
          },
        },
      },
    ]);

    expect(rule.entries[0].criteria).toEqual(['Lead.Email equals (blank)', 'Lead.City equals Lead.State', 'Lead.City somethingNew x']);
  });

  it('handles missing records and entries without any properties', () => {
    expect(normalizeAssignmentRules([null, {}, { assignmentRule: null }])).toEqual([]);
    const [rule] = normalizeAssignmentRules([{ assignmentRule: { fullName: 'Rule', ruleEntry: [null] } }] as never);
    expect(rule.entries).toEqual([
      { criteria: [], filterLogic: null, formula: null, assignedTo: null, assignedToType: null, emailTemplate: null },
    ]);
  });
});

describe('getAssignmentRuleSetupUrl', () => {
  it('links to the rule on the setup page of its object', () => {
    expect(getAssignmentRuleSetupUrl('Lead', '01Q000000000001AAA')).toBe(
      '/lightning/setup/LeadRules/page?address=%2Fsetup%2Fown%2Fentityruledetail.jsp%3Fid%3D01Q000000000001%26rtype%3D1%26entity%3DLead',
    );
    expect(getAssignmentRuleSetupUrl('Case', '01Q000000000001AAA')).toContain('/lightning/setup/CaseRules/');
  });
});
