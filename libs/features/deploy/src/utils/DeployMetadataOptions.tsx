import { css } from '@emotion/react';
import { DeployOptions, DeployOptionsTestLevel, SalesforceOrgUiType } from '@jetstream/types';
import { Checkbox, Icon, Radio, RadioGroup, Textarea, Tooltip } from '@jetstream/ui';
import { Fragment, FunctionComponent, useState } from 'react';

const SPLIT_LINE_COMMA = /(\n|, |,)/g;

const testLevelOptions: { label: string; value: DeployOptionsTestLevel | undefined }[] = [
  { label: 'Default - Run unmanaged tests in production, do not run any tests in other types of orgs', value: undefined },
  { label: 'Run specified Tests', value: 'RunSpecifiedTests' },
  { label: 'Do not run any tests', value: 'NoTestRun' },
  { label: 'Run unmanaged tests', value: 'RunLocalTests' },
  { label: 'Run all tests in org', value: 'RunAllTestsInOrg' },
];

function parseRunTests(value: string): string[] {
  return value
    .replace(SPLIT_LINE_COMMA, ',')
    .split(',')
    .map((testName) => testName.trim())
    .filter(Boolean);
}

export interface DeployMetadataOptionsProps {
  deployOptions?: DeployOptions;
  hiddenOptions?: Set<keyof DeployOptions>;
  disabledOptions?: Set<keyof DeployOptions>;
  isSinglePackage?: boolean;
  orgType?: SalesforceOrgUiType;
  onChange: (deployOptions: DeployOptions) => void;
}

export const DeployMetadataOptions: FunctionComponent<DeployMetadataOptionsProps> = ({
  deployOptions = {},
  hiddenOptions = new Set(),
  disabledOptions = new Set(),
  isSinglePackage,
  orgType,
  onChange,
}) => {
  const [allowMissingFiles, setAllowMissingFiles] = useState(deployOptions.allowMissingFiles ?? false);
  const [autoUpdatePackage, setAutoUpdatePackage] = useState(deployOptions.autoUpdatePackage ?? false);
  const [checkOnly, setCheckOnly] = useState(deployOptions.checkOnly ?? false);
  const [ignoreWarnings, setIgnoreWarnings] = useState(deployOptions.ignoreWarnings ?? false);
  const [purgeOnDelete, setPurgeOnDelete] = useState(deployOptions.purgeOnDelete ?? false);
  const [rollbackOnError, setRollbackOnError] = useState(deployOptions.rollbackOnError ?? true);
  const [singlePackage, setSinglePackage] = useState(deployOptions.singlePackage ?? true);
  const [testLevel, setTestLevel] = useState<DeployOptionsTestLevel | undefined>(deployOptions.testLevel ?? undefined);

  // Salesforce rejects a quick deploy of any validation that ran no tests; the default test level runs none outside production
  const runsNoTests = testLevel === 'NoTestRun' || (!testLevel && !!orgType && orgType !== 'Production');
  const runSpecifiedTestsVisible = testLevel === 'RunSpecifiedTests';
  const [runTestsStr, setRunTestsStr] = useState<string>(deployOptions.runTests?.join('\n') ?? '');

  /**
   * Report changes from the event handler rather than an effect. An effect chain schedules extra renders per
   * keystroke, and input faster than those renders (text expanders, macros) throws "Maximum update depth exceeded".
   */
  function handleChange(changes: Partial<DeployOptions>) {
    onChange({
      allowMissingFiles,
      autoUpdatePackage,
      checkOnly,
      ignoreWarnings,
      purgeOnDelete,
      rollbackOnError,
      singlePackage,
      testLevel,
      runTests: parseRunTests(runTestsStr),
      ...changes,
    });
  }

  return (
    <Fragment>
      <fieldset className="slds-form-element slds-m-top_small">
        <legend className="slds-form-element__legend slds-form-element__label">Deployment Options</legend>
        <div className="slds-form-element__icon">
          <Tooltip id="upload-options" content="Learn more about these options">
            <a
              href="https://developer.salesforce.com/docs/atlas.en-us.api_meta.meta/api_meta/meta_deploy.htm#deploy_options"
              target="_blank"
              rel="noopener noreferrer"
            >
              <Icon type="utility" icon="new_window" className="slds-icon slds-text-link slds-icon_xx-small cursor-pointer" />
            </a>
          </Tooltip>
        </div>
        {/* TODO: disable this if org is a production org (parent should own this) */}
        {!hiddenOptions.has('allowMissingFiles') && (
          <Checkbox
            id="deploy-allowMissingFiles"
            checked={allowMissingFiles}
            label="Allow Missing Files"
            labelHelp="allowMissingFiles - Allows the deployment to succeed if files are specified in your package.xml but are not included in the deployment. Not allowed for production orgs."
            onChange={(value) => {
              setAllowMissingFiles(value);
              handleChange({ allowMissingFiles: value });
            }}
            disabled={disabledOptions.has('allowMissingFiles')}
          />
        )}
        {!hiddenOptions.has('autoUpdatePackage') && (
          <Checkbox
            id="deploy-autoUpdatePackage"
            checked={autoUpdatePackage}
            label="Auto Update Package"
            labelHelp="autoUpdatePackage - Allow files in your package to be deployed even if omitted from the package.xml. Usee this option to update an existing outbound changeset."
            onChange={(value) => {
              setAutoUpdatePackage(value);
              handleChange({ autoUpdatePackage: value });
            }}
            disabled={disabledOptions.has('autoUpdatePackage')}
          />
        )}
        {!hiddenOptions.has('checkOnly') && (
          <Checkbox
            id="deploy-checkOnly"
            checked={checkOnly}
            label="Validate Only"
            labelHelp="checkOnly - Set to true to validate the deployment without making actual changes."
            onChange={(value) => {
              setCheckOnly(value);
              handleChange({ checkOnly: value });
            }}
            disabled={disabledOptions.has('checkOnly')}
          />
        )}
        {!hiddenOptions.has('ignoreWarnings') && (
          <Checkbox
            id="deploy-ignoreWarnings"
            checked={ignoreWarnings}
            label="Ignore Warnings"
            labelHelp="ignoreWarnings - Allow deployment to succeed even if there are warnings."
            onChange={(value) => {
              setIgnoreWarnings(value);
              handleChange({ ignoreWarnings: value });
            }}
            disabled={disabledOptions.has('ignoreWarnings')}
          />
        )}
        {!hiddenOptions.has('rollbackOnError') && (
          <Checkbox
            id="deploy-rollbackOnError"
            checked={rollbackOnError}
            label="Rollback on Error"
            labelHelp="rollbackOnError - Allow deployment to partially succeed even if there are errors with some components."
            hasError={!rollbackOnError && orgType === 'Production'}
            errorMessage="Rollback on Error is required for production orgs"
            onChange={(value) => {
              setRollbackOnError(value);
              handleChange({ rollbackOnError: value });
            }}
            disabled={disabledOptions.has('rollbackOnError')}
          />
        )}
        {!hiddenOptions.has('purgeOnDelete') && (
          <Checkbox
            id="deploy-purgeOnDelete"
            checked={purgeOnDelete}
            label="Skip Recycle Bin on Delete"
            labelHelp="purgeOnDelete - Skip the recycle bin for deleted components in a destructive package."
            onChange={(value) => {
              setPurgeOnDelete(value);
              handleChange({ purgeOnDelete: value });
            }}
            disabled={disabledOptions.has('purgeOnDelete')}
          />
        )}
        {!hiddenOptions.has('singlePackage') && (
          <Checkbox
            id="deploy-singlePackage"
            hasError={(isSinglePackage && !singlePackage) || (!isSinglePackage && singlePackage)}
            errorMessage={
              isSinglePackage
                ? 'It appears that you have a single package within your zip file.'
                : 'It appears that you have multiple packages within your zip file.'
            }
            checked={singlePackage}
            label="Single Package"
            labelHelp="singlePackage - Set to true if your package.xml is in the root of your zip file."
            onChange={(value) => {
              setSinglePackage(value);
              handleChange({ singlePackage: value });
            }}
            disabled={disabledOptions.has('singlePackage')}
          />
        )}
      </fieldset>

      {!hiddenOptions.has('testLevel') && (
        <>
          <RadioGroup
            className="slds-m-top_small"
            idPrefix="deploy"
            label="Unit Tests to Run"
            labelHelp="testLevel - This determines which unit tests will be initiated as part of the deployment."
            errorMessage="Do not run any tests is not allowed for production orgs"
            hasError={testLevel === 'NoTestRun' && orgType === 'Production'}
          >
            {testLevelOptions.map((item) => (
              <Radio
                key={item.value || 'default'}
                name="deploy-test-level"
                label={item.label}
                value={item.value || ''}
                disabled={disabledOptions.has('testLevel')}
                checked={item.value === testLevel}
                onChange={(value) => {
                  const nextTestLevel = (value as DeployOptionsTestLevel) || undefined;
                  setTestLevel(nextTestLevel);
                  handleChange({ testLevel: nextTestLevel });
                }}
              />
            ))}
          </RadioGroup>
          {checkOnly && runsNoTests && (
            <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small" data-testid="deploy-quick-deploy-test-hint">
              <Icon type="utility" icon="info" className="slds-icon slds-icon-text-default slds-icon_xx-small slds-m-right_xx-small" />
              Quick Deploy is only available for validations that run at least one test.
            </p>
          )}
          <div
            css={css`
              min-height: 110px;
            `}
          >
            {runSpecifiedTestsVisible && !hiddenOptions.has('runTests') && (
              <Textarea
                id="deploy-runTests"
                label="Specified Tests"
                labelHelp="runTests - One test per line or comma delimited."
                helpText="One test per line or comma delimited"
                isRequired
              >
                <textarea
                  id="deploy-runTests"
                  className="slds-textarea"
                  disabled={disabledOptions.has('runTests')}
                  value={runTestsStr}
                  onChange={(event) => {
                    setRunTestsStr(event.target.value);
                    handleChange({ runTests: parseRunTests(event.target.value) });
                  }}
                  maxLength={2500}
                />
              </Textarea>
            )}
          </div>
        </>
      )}
    </Fragment>
  );
};

export default DeployMetadataOptions;
