import { css } from '@emotion/react';
import { SalesforceOrgUi } from '@jetstream/types';
import { Popover, SalesforceLogin, Spinner } from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent } from 'react';
import { AssignmentRuleEntry, getAssignmentRuleSetupUrl } from '../utils/assignment-rule-details';
import { AssignmentRuleDetailsState } from './useAssignmentRuleDetails';

export interface AssignmentRulePopoverProps {
  selectedOrg: SalesforceOrgUi;
  sobject: string;
  ruleId: string;
  ruleName: string;
  isActive: boolean;
  details: AssignmentRuleDetailsState;
  onOpen: () => void;
}

/** "View rule" button that shows the steps of an assignment rule */
export const AssignmentRulePopover: FunctionComponent<AssignmentRulePopoverProps> = ({
  selectedOrg,
  sobject,
  ruleId,
  ruleName,
  isActive,
  details,
  onOpen,
}) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  return (
    <Popover
      placement="right"
      size="large"
      header={
        <header className="slds-popover__header">
          <h2 className="slds-text-heading_small" title={ruleName}>
            {ruleName} ({isActive ? 'Active' : 'Inactive'})
          </h2>
        </header>
      }
      bodyStyle={css`
        max-height: 60vh;
        overflow-y: auto;
      `}
      content={<AssignmentRuleSteps ruleName={ruleName} details={details} />}
      footer={
        <footer className="slds-popover__footer">
          <SalesforceLogin
            serverUrl={serverUrl}
            org={selectedOrg}
            skipFrontDoorAuth={skipFrontDoorAuth}
            returnUrl={getAssignmentRuleSetupUrl(sobject, ruleId)}
            iconPosition="right"
          >
            Open in Salesforce
          </SalesforceLogin>
        </footer>
      }
      buttonProps={{ className: 'slds-button', 'aria-label': `View rule ${ruleName}` }}
      onChange={(isOpen) => {
        if (isOpen) {
          onOpen();
        }
      }}
    >
      View rule
    </Popover>
  );
};

const AssignmentRuleSteps: FunctionComponent<Pick<AssignmentRulePopoverProps, 'ruleName' | 'details'>> = ({ ruleName, details }) => {
  if (details.status === 'idle' || details.status === 'loading') {
    return (
      <div
        className="slds-is-relative"
        css={css`
          min-height: 5rem;
        `}
      >
        <Spinner size="small" />
      </div>
    );
  }

  const rule = details.rules.find(({ name }) => name === ruleName);
  if (!rule) {
    return (
      <p className="slds-text-color_weak" role="status">
        Could not load the rule details. You can still use this rule for your load.
      </p>
    );
  }

  if (!rule.entries.length) {
    return <p>This rule does not have any entries.</p>;
  }

  return (
    <>
      <p className="slds-m-bottom_x-small">Entries are evaluated in order and the first match wins.</p>
      <ol>
        {rule.entries.map((entry, i) => (
          <li key={i} className="slds-p-vertical_x-small slds-border_top">
            <AssignmentRuleStep entry={entry} stepNumber={i + 1} />
          </li>
        ))}
      </ol>
    </>
  );
};

const AssignmentRuleStep: FunctionComponent<{ entry: AssignmentRuleEntry; stepNumber: number }> = ({ entry, stepNumber }) => {
  const { criteria, filterLogic, formula, assignedTo, assignedToType, emailTemplate } = entry;
  return (
    <div
      css={css`
        overflow-wrap: anywhere;
      `}
    >
      <h3 className="slds-text-title_bold">Step {stepNumber}</h3>
      {formula && (
        <>
          <p>If this formula is true:</p>
          <pre
            className="slds-text-font_monospace slds-p-left_small"
            css={css`
              white-space: pre-wrap;
            `}
          >
            {formula}
          </pre>
        </>
      )}
      {!formula && criteria.length === 0 && <p>Matches every record</p>}
      {!formula && criteria.length === 1 && <p>If {criteria[0]}</p>}
      {!formula && criteria.length > 1 && (
        <>
          <p>{filterLogic ? `If ${filterLogic}:` : 'If all of these are true:'}</p>
          <ol className="slds-list_ordered">
            {criteria.map((criteriaText, i) => (
              <li key={i}>{criteriaText}</li>
            ))}
          </ol>
        </>
      )}
      <p>
        {assignedTo ? (
          <>
            Assign to {assignedToType?.toLowerCase()} <strong>{assignedTo}</strong>
          </>
        ) : (
          'No user or queue is set'
        )}
      </p>
      {emailTemplate && <p>Email template: {emailTemplate}</p>}
    </div>
  );
};
