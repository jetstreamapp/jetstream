import { css, SerializedStyles } from '@emotion/react';
import { SFDC_LOGIN_URL_PRE_RELEASE, SFDC_LOGIN_URL_PROD, SFDC_LOGIN_URL_SANDBOX } from '@jetstream/shared/constants';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { addOrg } from '@jetstream/shared/ui-utils';
import {
  AddOrgError,
  AddOrgHandlerFn,
  getSalesforceOauthClient,
  isRecoverableAddOrgError,
  SalesforceOauthClient,
  SalesforceOrgUi,
} from '@jetstream/types';
import {
  Checkbox,
  CheckboxToggle,
  Grid,
  GridCol,
  Icon,
  Input,
  Popover,
  PopoverRef,
  Radio,
  RadioGroup,
  ReadOnlyFormElement,
} from '@jetstream/ui';
import { fromAppState, useCanPerformOperation } from '@jetstream/ui/app-state';
import classNames from 'classnames';
import { useAtomValue } from 'jotai';
import { FunctionComponent, ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { OauthClientErrorNotice } from './OauthClientErrorNotice';
import { getExistingOrgDomain, getReconnectLoginUrl, parseSalesforceLoginUrl } from './salesforce-login-url.utils';
import {
  getPackageInstallTarget,
  getRememberedOauthClient,
  JETSTREAM_PACKAGE_DOCS_URL,
  rememberOauthClient,
  SALESFORCE_OAUTH_CLIENT_LABELS,
} from './salesforce-oauth-client.utils';
import { useEcaConnectionOptions } from './useEcaConnectionOptions';

type OrgType = 'prod' | 'sandbox' | 'pre-release' | 'custom';

type AddOrgOptions = Parameters<AddOrgHandlerFn>[0];

/** What the user filled in for an attempt, so the dialog shows it again when the attempt comes back with an error */
interface AddOrgAttempt {
  options: AddOrgOptions;
  form: {
    orgType: OrgType;
    customUrl: string;
    advancedOptionsEnabled: boolean;
    addLoginTrue: boolean;
    addToActiveOrgGroup: boolean;
  };
}

const RECONNECT_LOGIN_URL_IDS = {
  label: 'org-reconnect-login-url-label',
  value: 'org-reconnect-login-url',
  help: 'org-reconnect-login-url-help',
};

/** Lines the help text up with the name of its option, SLDS lets a radio's label wrap underneath the radio button */
const oauthClientGroupCss = css`
  .slds-radio {
    display: block;
  }
  .slds-radio + .slds-radio {
    margin-top: 0.5rem;
  }
  .slds-radio .slds-radio__label {
    display: flex;
    align-items: flex-start;
  }
  .slds-radio .slds-radio_faux {
    margin-top: 0.125rem;
  }
  .slds-radio .slds-form-element__label {
    margin: 0;
    padding: 0;
    hyphens: manual;
  }
`;

const oauthClientHelpTextCss = css`
  display: block;
`;

function OauthClientLabel({ oauthClient, helpText }: { oauthClient: SalesforceOauthClient; helpText: ReactNode }) {
  return (
    <span>
      {SALESFORCE_OAUTH_CLIENT_LABELS[oauthClient]}
      <span className="slds-text-body_small slds-text-color_weak" css={oauthClientHelpTextCss}>
        {helpText}
      </span>
    </span>
  );
}

const loginUrlMap = {
  prod: SFDC_LOGIN_URL_PROD,
  sandbox: SFDC_LOGIN_URL_SANDBOX,
  'pre-release': SFDC_LOGIN_URL_PRE_RELEASE,
};

export interface AddOrgProps {
  className?: string;
  label?: string;
  popoverLabel?: string;
  disabled?: boolean;
  omitIcon?: boolean;
  /** Extra styles for the visible label, e.g. to visually hide it on narrow viewports while it stays the button's name */
  labelCss?: SerializedStyles;
  /**
   * Adds a link to the Manage Orgs page in the popover footer. Requires a router context.
   */
  showManageOrgsLink?: boolean;
  /**
   * If provided, the form will be pre-populated to reconnect the existing org.
   * Reconnecting is always available, only connecting a new org depends on the member's access profile. Members
   * who cannot connect new orgs can only reconnect to the existing org's login url.
   */
  existingOrg?: SalesforceOrgUi;
  onAddOrg: (org: SalesforceOrgUi, switchActiveOrg: boolean) => void;
  /**
   * If provided, this will be used instead of the default addOrg function.
   * This is used in the desktop app to open the browser for the login process.
   */
  onAddOrgHandlerFn?: AddOrgHandlerFn;
}

export const AddOrg: FunctionComponent<AddOrgProps> = ({
  className,
  label = 'Add Org',
  popoverLabel = 'Add New Org',
  disabled,
  omitIcon,
  labelCss,
  showManageOrgsLink,
  existingOrg,
  onAddOrg,
  onAddOrgHandlerFn = addOrg,
}) => {
  const popoverRef = useRef<PopoverRef>(null);
  const [orgType, setOrgType] = useState<OrgType>(() => (getExistingOrgDomain(existingOrg) ? 'custom' : 'prod'));
  const [customUrl, setCustomUrl] = useState<string>(() => getExistingOrgDomain(existingOrg) || '');
  const [advancedOptionsEnabled, setAdvancedOptionsEnabled] = useState(false);
  const [addLoginTrue, setAddLoginTrue] = useState(false);
  const [addToActiveOrgGroup, setAddToActiveOrgGroup] = useState(true);
  const applicationState = useAtomValue(fromAppState.applicationCookieState);
  const orgGroup = useAtomValue(fromAppState.jetstreamActiveGroupSelector);
  const canConnectOrgs = useCanPerformOperation('orgs.connect');
  const {
    canUseEca: showOauthClientChoice,
    defaultOauthClient,
    ecaOrgMovesToConnectedApp,
  } = useEcaConnectionOptions(existingOrg?.oauthClient);
  // A reconnect starts on the app the org is connected with today, so it never moves apps unless the user picks one
  const [oauthClient, setOauthClient] = useState<SalesforceOauthClient>(() => getSalesforceOauthClient(existingOrg?.oauthClient));
  // The external client app is only ever sent when it can be used
  const effectiveOauthClient: SalesforceOauthClient = showOauthClientChoice ? oauthClient : defaultOauthClient;
  /** The user's last choice for a new org: what they picked here, or what was remembered from before */
  const rememberedOauthClientRef = useRef<SalesforceOauthClient | null>(null);
  const lastAttemptRef = useRef<AddOrgAttempt | null>(null);
  const [recoverableError, setRecoverableError] = useState<AddOrgError | null>(null);
  /** Login url of the attempt the error is about, so the way to get the package installed is given for that org */
  const [failedLoginUrl, setFailedLoginUrl] = useState<string | null>(null);

  // A new org starts on the connection type the user picked last time, or the connected app when there is none
  useEffect(() => {
    if (existingOrg || !showOauthClientChoice) {
      return;
    }
    let isCurrent = true;
    getRememberedOauthClient().then((rememberedOauthClient) => {
      // A choice made before the stored one was read is the newer of the two
      if (!isCurrent || !rememberedOauthClient || rememberedOauthClientRef.current) {
        return;
      }
      rememberedOauthClientRef.current = rememberedOauthClient;
      setOauthClient(rememberedOauthClient);
    });
    return () => {
      isCurrent = false;
    };
  }, [existingOrg, showOauthClientChoice]);

  const reconnectOnlyLoginUrl = existingOrg && !canConnectOrgs ? getReconnectLoginUrl(existingOrg) : null;

  const parsedCustomUrl = useMemo(() => parseSalesforceLoginUrl(customUrl), [customUrl]);
  const showCustomUrlError = orgType === 'custom' && !!customUrl.trim() && !parsedCustomUrl.success;
  const selectedLoginUrl = orgType === 'custom' ? (parsedCustomUrl.success ? parsedCustomUrl.loginUrl : null) : loginUrlMap[orgType];
  const loginUrl = reconnectOnlyLoginUrl ?? selectedLoginUrl;
  const canContinue = !!loginUrl;

  function handleOauthClientChange(value: SalesforceOauthClient) {
    setOauthClient(value);
    // The error was about the previous choice
    setRecoverableError(null);
    // What is picked to reconnect one org says nothing about what the user wants for the next new org
    if (existingOrg) {
      return;
    }
    rememberedOauthClientRef.current = value;
    rememberOauthClient(value);
  }

  function handleAddOrgError(error: AddOrgError) {
    // Handlers only report recoverable errors, this keeps a handler that reports more from showing the wrong recovery
    if (!isRecoverableAddOrgError(error)) {
      return;
    }
    // Closing the dialog during the Salesforce login resets the form, so show what was actually attempted again
    const attempt = lastAttemptRef.current;
    if (attempt) {
      setOrgType(attempt.form.orgType);
      setCustomUrl(attempt.form.customUrl);
      setAdvancedOptionsEnabled(attempt.form.advancedOptionsEnabled);
      setAddLoginTrue(attempt.form.addLoginTrue);
      setAddToActiveOrgGroup(attempt.form.addToActiveOrgGroup);
      setOauthClient(getSalesforceOauthClient(attempt.options.oauthClient));
    }
    setRecoverableError(error);
    setFailedLoginUrl(attempt?.options.loginUrl ?? null);
    // The user may have closed the dialog while signing in to Salesforce
    popoverRef.current?.open();
  }

  function startAddOrg(options: AddOrgOptions) {
    setRecoverableError(null);
    onAddOrgHandlerFn(
      options,
      (addedOrg: SalesforceOrgUi) => {
        popoverRef.current?.close();
        onAddOrg(addedOrg, true);
      },
      handleAddOrgError,
    );
  }

  function handleAddOrg() {
    if (!loginUrl) {
      return;
    }
    const options: AddOrgOptions = {
      serverUrl: applicationState.serverUrl,
      loginUrl,
      addLoginTrue: advancedOptionsEnabled && addLoginTrue,
      orgGroupId: addToActiveOrgGroup ? orgGroup?.id : null,
      loginHint: existingOrg?.username,
      oauthClient: effectiveOauthClient,
    };
    lastAttemptRef.current = {
      options,
      form: { orgType, customUrl, advancedOptionsEnabled, addLoginTrue, addToActiveOrgGroup },
    };
    startAddOrg(options);
  }

  /** Retry the last attempt exactly as it was made, only with the connected app, which works without the package */
  function handleRetryWithConnectedApp() {
    const attempt = lastAttemptRef.current;
    if (!attempt) {
      return;
    }
    const retryOptions: AddOrgOptions = { ...attempt.options, oauthClient: 'CONNECTED_APP' };
    lastAttemptRef.current = { ...attempt, options: retryOptions };
    setOauthClient('CONNECTED_APP');
    startAddOrg(retryOptions);
  }

  function handleReset() {
    setRecoverableError(null);
    if (existingOrg) {
      // A choice that was never submitted is not carried over to the next time the org is reconnected
      setOauthClient(getSalesforceOauthClient(existingOrg.oauthClient));
      return;
    }
    setOauthClient(rememberedOauthClientRef.current ?? getSalesforceOauthClient(null));
    setOrgType('prod');
    setCustomUrl('');
    setAdvancedOptionsEnabled(false);
    setAddLoginTrue(false);
    setAddToActiveOrgGroup(true);
  }

  if (!existingOrg && !canConnectOrgs) {
    return null;
  }

  return (
    // TODO: figure out way to close this once an org is added - this was fixed, but it caused the component to fully re-render each time!
    <Popover
      ref={popoverRef}
      size="large"
      onChange={(isOpen) => !isOpen && handleReset()}
      // placement="bottom-end"
      header={
        <header className="slds-popover__header">
          <h2 className="slds-truncate slds-text-heading_small" title="Add New Org">
            {popoverLabel}
          </h2>
        </header>
      }
      content={
        <div className="slds-text-align_left">
          {reconnectOnlyLoginUrl ? (
            <ReadOnlyFormElement
              id={RECONNECT_LOGIN_URL_IDS.value}
              label={<span id={RECONNECT_LOGIN_URL_IDS.label}>Salesforce Login URL</span>}
              helpText={
                <span id={RECONNECT_LOGIN_URL_IDS.help}>
                  Your team's access profile allows reconnecting orgs you have already added, but not connecting new orgs.
                </span>
              }
              value={reconnectOnlyLoginUrl}
            />
          ) : (
            <>
              <RadioGroup label="Salesforce Org Type">
                <Radio
                  name="org-type"
                  label="Production / Developer"
                  value="prod"
                  checked={orgType === 'prod'}
                  onChange={() => setOrgType('prod')}
                />
                <Radio
                  name="org-type"
                  label="Sandbox (test.salesforce.com)"
                  value="sandbox"
                  checked={orgType === 'sandbox'}
                  onChange={() => setOrgType('sandbox')}
                />
                <Radio
                  name="org-type"
                  label="Pre-release"
                  value="pre-release"
                  checked={orgType === 'pre-release'}
                  onChange={() => setOrgType('pre-release')}
                />
                <Radio
                  name="org-type"
                  label="Custom Login URL"
                  value="custom"
                  checked={orgType === 'custom'}
                  onChange={() => setOrgType('custom')}
                />
              </RadioGroup>

              {orgType === 'custom' && (
                <Input
                  id="org-custom-url"
                  label="Salesforce Login URL"
                  labelHelp="Enter your My Domain, or paste any Salesforce URL. A domain containing -- is treated as a sandbox unless it names another environment, such as .develop."
                  isRequired
                  hasError={showCustomUrlError}
                  errorMessageId="org-custom-url-error"
                  errorMessage={!parsedCustomUrl.success ? parsedCustomUrl.error : null}
                  helpText={
                    parsedCustomUrl.success ? (
                      <Grid vertical>
                        <span className="slds-truncate" title={parsedCustomUrl.loginUrl}>
                          {parsedCustomUrl.loginUrl}
                        </span>
                        {parsedCustomUrl.isSandbox && (
                          <span>
                            <Icon
                              type="utility"
                              icon="success"
                              className="slds-icon slds-icon_xx-small slds-icon-text-success slds-m-right_xx-small"
                              omitContainer
                            />
                            Sandbox detected
                          </span>
                        )}
                      </Grid>
                    ) : null
                  }
                >
                  <input
                    id="org-custom-url"
                    className="slds-input"
                    placeholder="acme or acme--uat.sandbox"
                    value={customUrl}
                    aria-describedby={showCustomUrlError ? 'org-custom-url-error' : undefined}
                    aria-invalid={showCustomUrlError}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setCustomUrl(event.target.value || '')}
                  />
                </Input>
              )}
            </>
          )}
          {showOauthClientChoice && (
            <RadioGroup label="Connection type" className="slds-m-top_small" css={oauthClientGroupCss}>
              <Radio
                name="oauth-client"
                value="CONNECTED_APP"
                checked={oauthClient === 'CONNECTED_APP'}
                onChange={() => handleOauthClientChange('CONNECTED_APP')}
                label={<OauthClientLabel oauthClient="CONNECTED_APP" helpText="No package needed, but some orgs require admin approval." />}
              />
              <Radio
                name="oauth-client"
                value="ECA"
                checked={oauthClient === 'ECA'}
                onChange={() => handleOauthClientChange('ECA')}
                label={<OauthClientLabel oauthClient="ECA" helpText="Requires the Jetstream package to be installed in the org." />}
              />
            </RadioGroup>
          )}
          {/* Outside the group, where a link would be presented as one of the radio buttons */}
          {showOauthClientChoice && (
            <p className="slds-text-body_small slds-text-color_weak slds-m-top_x-small">
              {/* The error explains how to get the package installed itself */}
              {!recoverableError && (
                <>
                  <a href={getPackageInstallTarget(loginUrl).installDocsUrl} target="_blank" rel="noopener noreferrer">
                    Install the package
                  </a>
                  {' · '}
                </>
              )}
              <a href={JETSTREAM_PACKAGE_DOCS_URL} target="_blank" rel="noopener noreferrer">
                Compare connection types
              </a>
            </p>
          )}
          {ecaOrgMovesToConnectedApp && (
            <p className="slds-text-body_small slds-text-color_weak slds-m-top_small">
              This org was connected with the external client app, which is not available here, so it will be reconnected with the connected
              app.
            </p>
          )}
          {recoverableError && (
            <OauthClientErrorNotice
              className="slds-m-top_small"
              error={recoverableError}
              loginUrl={failedLoginUrl}
              orgIsSandbox={existingOrg?.orgIsSandbox}
              retry={{
                label: existingOrg ? 'Reconnect with the connected app instead' : 'Connect with the connected app instead',
                onRetryWithConnectedApp: handleRetryWithConnectedApp,
              }}
            />
          )}
          {orgGroup && (
            <Checkbox
              id="add-to-active-group"
              className="slds-m-top_small"
              label={`Add to "${orgGroup.name}"`}
              labelHelp="Adds the new org to the currently active group, otherwise the org will not be assigned to any group."
              checked={addToActiveOrgGroup}
              onChange={setAddToActiveOrgGroup}
            />
          )}
          <div className="slds-m-top_small">
            <CheckboxToggle
              id="advanced-settings-toggle"
              checked={advancedOptionsEnabled}
              label="Advanced options"
              labelPosition="right"
              ariaExpanded={advancedOptionsEnabled}
              ariaControls="advanced-settings"
              onChange={setAdvancedOptionsEnabled}
            />
            <div id="advanced-settings">
              {advancedOptionsEnabled && (
                <Checkbox
                  id="advanced-settings-login-true"
                  label={`Add "login=true" to url`}
                  labelHelp="Allows bypassing SSO if your admin has enabled this option."
                  checked={addLoginTrue}
                  onChange={setAddLoginTrue}
                />
              )}
            </div>
          </div>
        </div>
      }
      footer={
        <footer className="slds-popover__footer">
          <Grid verticalAlign="center">
            <GridCol>
              {showManageOrgsLink && (
                <Link
                  to={{ pathname: APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE, search: APP_ROUTES.SALESFORCE_ORG_GROUPS.SEARCH_PARAM }}
                  onClick={() => popoverRef.current?.close()}
                  className="slds-text-link slds-m-right_small"
                >
                  Manage Orgs
                </Link>
              )}
              <a href="https://docs.getjetstream.app/troubleshooting" target="_blank" rel="noopener noreferrer" className="slds-text-link">
                Trouble Connecting?
              </a>
            </GridCol>
            <GridCol bump="left">
              <button
                // While an error offers the connected app, that is the way forward and this would only repeat the attempt
                className={classNames('slds-button', recoverableError ? 'slds-button_neutral' : 'slds-button_brand')}
                // The fixed login url is not a form control, so tie it (and why it is fixed) to the button that uses it
                aria-describedby={
                  reconnectOnlyLoginUrl
                    ? `${RECONNECT_LOGIN_URL_IDS.label} ${RECONNECT_LOGIN_URL_IDS.value} ${RECONNECT_LOGIN_URL_IDS.help}`
                    : undefined
                }
                onClick={() => handleAddOrg()}
                disabled={!canContinue}
              >
                {recoverableError ? 'Try again' : 'Continue'}
              </button>
            </GridCol>
          </Grid>
        </footer>
      }
      buttonProps={{
        className: classNames('slds-button', className),
        disabled,
      }}
    >
      {!omitIcon && <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />}
      <span
        css={[
          css`
            text-wrap: nowrap;
          `,
          labelCss,
        ]}
      >
        {label}
      </span>
    </Popover>
  );
};
