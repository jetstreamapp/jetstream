import { css } from '@emotion/react';
import { LoginConfigurationWithCallbacks } from '@jetstream/auth/types';
import { saveOidcConfig, saveSamlConfig, StepUpCancelledError } from '@jetstream/shared/data';
import { getErrorMessage, nullifyEmptyStrings } from '@jetstream/shared/utils';
import { ariaDisabledButtonProps, fireToast, Modal, Radio, RadioGroup, ScopedNotification, Spinner, ViewDocsLink } from '@jetstream/ui';
import { useStepUpAuth } from '@jetstream/ui-core';
import { useState } from 'react';
import { TEAM_SSO_STEP_UP } from '../team-step-up-prompts';
import { ConfigureSsoOidcForm, ConfigureSsoOidcFormProps } from './ConfigureSsoOidcForm';
import { ConfigureSsoSamlForm, ConfigureSsoSamlFormProps } from './ConfigureSsoSamlForm';

export interface ConfigureSSOModalProps {
  teamId: string;
  existingSsoConfig: LoginConfigurationWithCallbacks | null;
  onClose: (updated?: boolean) => void;
}

export function ConfigureSsoModal({ teamId, existingSsoConfig, onClose }: ConfigureSSOModalProps) {
  const hasExisting = existingSsoConfig && existingSsoConfig.ssoProvider !== 'NONE';
  const [loading, setLoading] = useState(false);
  const [provider, setProvider] = useState<'OIDC' | 'SAML'>(() => (existingSsoConfig?.ssoProvider === 'SAML' ? 'SAML' : 'OIDC'));
  const [testResult, setTestResult] = useState<{ success: boolean; message?: string; authUrl?: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const { runWithStepUp } = useStepUpAuth();

  async function handleSave(
    payload:
      | { type: 'OIDC'; data: Parameters<ConfigureSsoOidcFormProps['onSave']>[0] }
      | { type: 'SAML'; data: Parameters<ConfigureSsoSamlFormProps['onSave']>[0] },
  ) {
    // Enter in a field submits the form without going through the aria-disabled button's guarded click
    if (loading) {
      return;
    }
    try {
      setLoading(true);
      setTestResult(null);
      setSaveError(null);

      payload = nullifyEmptyStrings(payload);

      if (payload.type === 'OIDC') {
        const { data } = payload;
        await runWithStepUp(({ stepUpNonce }) => saveOidcConfig(teamId, data, stepUpNonce), TEAM_SSO_STEP_UP);
        fireToast({ type: 'success', message: 'OIDC configuration saved successfully' });
      } else {
        const { data } = payload;
        await runWithStepUp(({ stepUpNonce }) => saveSamlConfig(teamId, data, stepUpNonce), TEAM_SSO_STEP_UP);
        fireToast({ type: 'success', message: 'SAML configuration saved successfully' });
      }

      onClose(true);
    } catch (error) {
      // Dismissing the identity prompt is not a failure: the form stays open with what was entered
      if (error instanceof StepUpCancelledError) {
        return;
      }
      // Surface the failure inline (persistent, next to the form) in addition to a toast — a
      // transient toast is easy to miss for a save the user is actively watching in the modal.
      const message = getErrorMessage(error);
      setSaveError(message);
      fireToast({ type: 'error', message: `Failed to save SSO configuration: ${message}` });
    } finally {
      setLoading(false);
    }
  }

  return (
    <Modal
      header="Configure SSO Provider"
      tagline={
        <p>
          Refer to the <ViewDocsLink path="/team-management/sso/overview" className="d-inline-block" /> for detailed setup instructions.
        </p>
      }
      size="lg"
      closeOnBackdropClick={false}
      footer={
        <>
          <button className="slds-button slds-button_neutral" disabled={loading} onClick={() => onClose()}>
            Cancel
          </button>
          {/* aria-disabled keeps focus on the button while the submit disables it; the guarded click blocks re-submits */}
          <button
            form="sso-form"
            className="slds-button slds-button_brand slds-is-relative"
            type="submit"
            {...ariaDisabledButtonProps(loading, () => {})}
          >
            {loading && <Spinner size="x-small" />}
            Save Configuration
          </button>
        </>
      }
      onClose={() => onClose()}
    >
      {saveError && (
        // Sticky so the error stays visible when the form has been scrolled down
        <div
          className="slds-m-bottom_medium"
          css={css`
            position: sticky;
            top: 0;
            z-index: 1;
          `}
        >
          <ScopedNotification theme="error">{saveError}</ScopedNotification>
        </div>
      )}

      {!hasExisting && (
        <div className="slds-m-bottom_medium">
          <RadioGroup label="Select SSO Provider">
            <Radio
              name="sso-provider"
              label="OIDC (Okta, Azure AD, Google Workspace, etc.)"
              value="OIDC"
              checked={provider === 'OIDC'}
              onChange={() => {
                setProvider('OIDC');
                setSaveError(null);
              }}
            />
            <Radio
              name="sso-provider"
              label="SAML 2.0"
              value="SAML"
              checked={provider === 'SAML'}
              onChange={() => {
                setProvider('SAML');
                setSaveError(null);
              }}
            />
          </RadioGroup>
        </div>
      )}

      {provider === 'OIDC' && (
        <ConfigureSsoOidcForm existingSsoConfig={existingSsoConfig} onSave={(data) => handleSave({ type: 'OIDC', data })} />
      )}

      {provider === 'SAML' && (
        <ConfigureSsoSamlForm teamId={teamId} existingSsoConfig={existingSsoConfig} onSave={(data) => handleSave({ type: 'SAML', data })} />
      )}

      {testResult && (
        <ScopedNotification theme={testResult.success ? 'success' : 'error'} className="slds-m-top_medium">
          {testResult.message}
          {testResult.authUrl && (
            <div className="slds-m-top_x-small">
              <a href={testResult.authUrl} target="_blank" rel="noopener noreferrer" className="slds-text-link">
                Test SSO Login
              </a>
            </div>
          )}
        </ScopedNotification>
      )}
    </Modal>
  );
}
