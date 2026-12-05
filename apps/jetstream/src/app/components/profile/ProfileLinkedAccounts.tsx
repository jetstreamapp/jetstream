import { css } from '@emotion/react';
import { LoginConfigAbility } from '@jetstream/acl';
import type { UserProfileIdentity, UserProfileUiWithIdentities } from '@jetstream/auth/types';
import { checkStepUpGrant, StepUpCancelledError } from '@jetstream/shared/data';
import { tracker, useCsrfToken } from '@jetstream/shared/ui-utils';
import { fireToast, Grid } from '@jetstream/ui';
import { useStepUpAuth } from '@jetstream/ui-core';
import { FormEvent, FunctionComponent } from 'react';
import { ProfileIdentityCard } from './ProfileIdentityCard';
import { MANAGE_LINKED_ACCOUNTS_STEP_UP } from './step-up-prompts';
import { useLinkAccount } from './useLinkAccount';

export interface ProfileLinkedAccountsProps {
  fullUserProfile: UserProfileUiWithIdentities;
  loginConfigAbility: LoginConfigAbility;
  onUserProfilesChange: (userProfile: UserProfileUiWithIdentities) => void;
}

const searchParams = new URLSearchParams({
  returnUrl: window.location.href,
  isAccountLink: 'true',
}).toString();

export const ProfileLinkedAccounts: FunctionComponent<ProfileLinkedAccountsProps> = ({
  fullUserProfile,
  loginConfigAbility,
  onUserProfilesChange,
}) => {
  const { unlinkAccount, providers } = useLinkAccount();
  const { csrfToken } = useCsrfToken();
  const { runWithStepUp } = useStepUpAuth();

  async function handleUnlinkAccount(identity: UserProfileIdentity) {
    try {
      const userProfile = await runWithStepUp(({ stepUpNonce }) => unlinkAccount(identity, stepUpNonce), MANAGE_LINKED_ACCOUNTS_STEP_UP);
      onUserProfilesChange(userProfile);
    } catch (ex) {
      if (ex instanceof StepUpCancelledError) {
        return;
      }
      fireToast({
        message: 'There was a problem unlinking your account. Try again or file a support ticket for assistance.',
        type: 'error',
      });
      tracker.error('Settings: Error unlinking account', ex);
    }
  }

  /**
   * Linking hands the browser to the provider and back, so the identity check happens first and its grant travels with
   * the form post (the server checks it again when the provider redirects back).
   */
  async function handleLinkSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const stepUpNonce = await runWithStepUp(async ({ stepUpNonce }) => {
        await checkStepUpGrant(stepUpNonce);
        return stepUpNonce;
      }, MANAGE_LINKED_ACCOUNTS_STEP_UP);
      (form.elements.namedItem('stepUpNonce') as HTMLInputElement).value = stepUpNonce ?? '';
      // Submitting the form element directly skips this handler, so it does not loop
      form.submit();
    } catch (ex) {
      if (ex instanceof StepUpCancelledError) {
        return;
      }
      fireToast({ message: 'We could not verify your identity. Try again or file a support ticket for assistance.', type: 'error' });
      tracker.error('Settings: Error verifying identity before linking an account', ex);
    }
  }

  const canLinkIdentity = loginConfigAbility.can('link', 'Identity');

  // If no linked identities and user cannot link identities, don't show the section
  if (fullUserProfile.identities.length === 0 && !canLinkIdentity) {
    return null;
  }

  return (
    <Grid className="slds-m-top_small" vertical>
      <h2 className="slds-text-heading_small">Linked Accounts</h2>
      <p>You can login to Jetstream using any of these accounts</p>
      <ul className="slds-has-dividers_around-space">
        {fullUserProfile.identities.map((identity) => (
          <ProfileIdentityCard
            key={identity.providerAccountId}
            omitUnlink={
              !canLinkIdentity ||
              loginConfigAbility.cannot('unlink', { type: 'Identity', provider: identity.provider }) ||
              (fullUserProfile.identities.length === 1 && !fullUserProfile.hasPasswordSet)
            }
            identity={identity}
            onUnlink={handleUnlinkAccount}
          />
        ))}
      </ul>
      {providers && csrfToken && canLinkIdentity && (
        <Grid wrap>
          {loginConfigAbility.can('link', { type: 'Identity', provider: 'google' }) && (
            <form
              className="w-100"
              css={css`
                max-width: 33rem;
              `}
              action={`${providers.google.signinUrl}?${searchParams}`}
              method="POST"
              onSubmit={handleLinkSubmit}
            >
              <input type="hidden" name="csrfToken" value={csrfToken} />
              <input type="hidden" name="stepUpNonce" defaultValue="" />
              <input type="hidden" name="callbackUrl" value={providers.google.callbackUrl} />
              <button type="submit" className="slds-button slds-button_neutral slds-m-top_small slds-m-right_smal slds-button_stretch">
                <img
                  src={providers.google.icon}
                  alt="Google"
                  className="slds-m-right_x-small"
                  css={css`
                    width: 1.25rem;
                    height: 1.25rem;
                  `}
                />
                Link Google Account
              </button>
            </form>
          )}
          {loginConfigAbility.can('link', { type: 'Identity', provider: 'salesforce' }) && (
            <form
              className="w-100"
              css={css`
                max-width: 33rem;
              `}
              action={`${providers.salesforce.signinUrl}?${searchParams}`}
              method="POST"
              onSubmit={handleLinkSubmit}
            >
              <input type="hidden" name="csrfToken" value={csrfToken} />
              <input type="hidden" name="stepUpNonce" defaultValue="" />
              <input type="hidden" name="callbackUrl" value={providers.salesforce.callbackUrl} />
              <button type="submit" className="slds-button slds-button_neutral slds-m-top_small slds-button_stretch">
                <img
                  src={providers.salesforce.icon}
                  alt="Salesforce"
                  className="slds-m-right_x-small"
                  css={css`
                    width: 1.25rem;
                    height: 1.25rem;
                  `}
                />
                Link Salesforce Account
              </button>
            </form>
          )}
        </Grid>
      )}
    </Grid>
  );
};
