import { css } from '@emotion/react';
import { queryWithCache } from '@jetstream/shared/data';
import { ListItem, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { Checkbox, Grid, Picklist, Spinner } from '@jetstream/ui';
import { FunctionComponent, useEffect, useState } from 'react';
import { AssignmentRulePopover } from './AssignmentRulePopover';
import { useAssignmentRuleDetails } from './useAssignmentRuleDetails';

interface AssignmentRuleRecord {
  Id: string;
  Name: string;
  Active: boolean;
}

export interface AssignmentRuleSelection {
  assignmentRuleId: Maybe<string>;
  /** The user asked for an assignment rule but has not chosen one, the load should not start */
  isRuleMissing: boolean;
}

export const NO_ASSIGNMENT_RULE: AssignmentRuleSelection = { assignmentRuleId: null, isRuleMissing: false };

const allowedObjects = new Set(['lead', 'case']);

/** Salesforce allows one active rule per object. Without one, only an unambiguous choice is made for the user. */
function getDefaultRuleId(rules: AssignmentRuleRecord[]): string | null {
  const defaultRule = rules.find(({ Active }) => Active) ?? (rules.length === 1 ? rules[0] : null);
  return defaultRule?.Id ?? null;
}

export interface LoadRecordsAssignmentRulesProps {
  selectedOrg: SalesforceOrgUi;
  selectedSObject: string;
  disabled?: boolean;
  /** Must be referentially stable */
  onAssignmentRule: (selection: AssignmentRuleSelection) => void;
}

export const LoadRecordsAssignmentRules: FunctionComponent<LoadRecordsAssignmentRulesProps> = (props) => {
  const { selectedOrg, selectedSObject } = props;
  if (!allowedObjects.has(selectedSObject.toLowerCase())) {
    return null;
  }
  // Start over when the org or object changes so that nothing from the previous one can be shown or loaded
  return <AssignmentRuleOptions key={`${selectedOrg.uniqueId}:${selectedSObject}`} {...props} />;
};

const AssignmentRuleOptions: FunctionComponent<LoadRecordsAssignmentRulesProps> = ({
  selectedOrg,
  selectedSObject,
  disabled,
  onAssignmentRule,
}) => {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [useAssignmentRules, setUseAssignmentRules] = useState(false);
  const [assignmentRules, setAssignmentRules] = useState<AssignmentRuleRecord[]>([]);
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const { details, loadDetails } = useAssignmentRuleDetails(selectedOrg, selectedSObject);

  const activeRule = assignmentRules.find(({ Active }) => Active);
  const selectedRule = assignmentRules.find(({ Id }) => Id === selectedRuleId);
  const isRuleMissing = useAssignmentRules && !selectedRuleId;

  useEffect(() => {
    onAssignmentRule({ assignmentRuleId: useAssignmentRules ? selectedRuleId : null, isRuleMissing });
  }, [useAssignmentRules, selectedRuleId, isRuleMissing, onAssignmentRule]);

  useEffect(() => {
    return () => onAssignmentRule(NO_ASSIGNMENT_RULE);
  }, [onAssignmentRule]);

  useEffect(() => {
    let isCurrent = true;
    queryWithCache<AssignmentRuleRecord>(
      selectedOrg,
      `SELECT Id, Name, Active FROM AssignmentRule WHERE SobjectType = '${selectedSObject}' ORDER BY Name`,
    )
      .then((results) => {
        if (isCurrent) {
          const rules = results.data.queryResults.records;
          setAssignmentRules(rules);
          // The org can be refreshed after the user made a choice, which must not be replaced
          setSelectedRuleId((priorId) => (rules.some(({ Id }) => Id === priorId) ? priorId : getDefaultRuleId(rules)));
          setStatus('loaded');
        }
      })
      .catch(() => {
        if (isCurrent) {
          setStatus('error');
        }
      });
    return () => {
      isCurrent = false;
    };
  }, [selectedOrg, selectedSObject]);

  function getMessage(): string | null {
    if (status === 'error') {
      return 'The assignment rules could not be loaded.';
    }
    if (status === 'loaded' && !assignmentRules.length) {
      return `There are no ${selectedSObject} assignment rules in this org.`;
    }
    if (useAssignmentRules) {
      return selectedRule ? 'Salesforce will run this rule on the records you load, which can change their owner.' : null;
    }
    if (activeRule) {
      return `“${activeRule.Name}” is the active rule. Jetstream only asks Salesforce to run it if you check this option.`;
    }
    return null;
  }

  function renderRulePopover({ Name, Active }: AssignmentRuleRecord) {
    return <AssignmentRulePopover ruleName={Name} isActive={Active} details={details} onOpen={loadDetails} />;
  }

  return (
    <div
      className="slds-is-relative"
      css={css`
        /* Holds the space of the loading and picklist states so the options below do not move */
        min-height: 3.75rem;
      `}
    >
      {status === 'loading' && <Spinner size="small" />}
      <Grid
        wrap
        verticalAlign="center"
        css={css`
          min-height: 2.25rem;
          gap: 0.25rem 0.75rem;
        `}
      >
        <Checkbox
          id="assignment-rule-toggle"
          labelHelp="Apply an assignment rule to this data load to set the owner of each record. This option is only available for Leads and Cases."
          label="Use Assignment Rules"
          checked={useAssignmentRules}
          disabled={disabled || !assignmentRules.length}
          onChange={setUseAssignmentRules}
        />
        {useAssignmentRules && (
          <Picklist
            id="assignment-rule"
            css={css`
              width: 20rem;
              max-width: 100%;
            `}
            label="Assignment Rule"
            hideLabel
            isRequired
            placeholder="Select an assignment rule"
            items={assignmentRules.map((rule): ListItem<string, AssignmentRuleRecord> => ({
              id: rule.Id,
              value: rule.Id,
              label: `${rule.Name} (${rule.Active ? 'Active' : 'Inactive'})`,
              meta: rule,
            }))}
            selectedItemIds={selectedRuleId ? [selectedRuleId] : undefined}
            allowDeselection={false}
            disabled={disabled}
            hasError={isRuleMissing}
            errorMessageId="assignment-rule-error"
            errorMessage="Select an assignment rule before starting the load."
            onChange={([item]: ListItem<string>[]) => item && setSelectedRuleId(item.id)}
          />
        )}
        {useAssignmentRules && selectedRule && renderRulePopover(selectedRule)}
      </Grid>
      <div className="slds-text-body_small slds-text-color_weak">
        <span aria-live="polite">{getMessage()}</span>
        {!useAssignmentRules && activeRule && <span className="slds-m-left_x-small">{renderRulePopover(activeRule)}</span>}
      </div>
    </div>
  );
};

export default LoadRecordsAssignmentRules;
