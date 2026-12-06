import { css } from '@emotion/react';
import { LoginConfigAbility } from '@jetstream/acl';
import type { UserProfileIdentity, UserProfileUiWithIdentities } from '@jetstream/auth/types';
import { STEP_UP_AUTH_REQUIRED_ERROR_TYPE } from '@jetstream/auth/types';
import { checkStepUpGrant, StepUpCancelledError } from '@jetstream/shared/data';
import { tracker, useCsrfToken } from '@jetstream/shared/ui-utils';
import { fireToast, Grid } from '@jetstream/ui';
import { useStepUpAuth } from '@jetstream/ui-core';
import { FormEvent, FunctionComponent, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ProfileIdentityCard } from './ProfileIdentityCard';
import { MANAGE_LINKED_ACCOUNTS_STEP_UP } from './step-up-prompts';
import { useLinkAccount } from './useLinkAccount';

export interface ProfileLinkedAccountsProps {
  fullUserProfile: UserProfileUiWithIdentities;
  loginConfigAbility: LoginConfigAbility;
  onUserProfilesChange: (userProfile: UserProfileUiWithIdentities) => void;
}

/** Set by the server when it sends the browser back here because a link could not go ahead (see auth.controller) */
const LINK_ERROR_PARAM = 'linkError';

/**
 * The return address leaves out the link error so that a link retried from a page showing one does not come back
 * to the same message after it succeeds.
 */
function getLinkSearchParams() {
  const returnUrl = new URL(window.location.href);
  returnUrl.searchParams.delete(LINK_ERROR_PARAM);
  return new URLSearchParams({ returnUrl: returnUrl.toString(), isAccountLink: 'true' }).toString();
}

export const ProfileLinkedAccounts: FunctionComponent<ProfileLinkedAccountsProps> = ({
  fullUserProfile,
  loginConfigAbility,
  onUserProfilesChange,
}) => {
  const { unlinkAccount, providers } = useLinkAccount();
  const { csrfToken } = useCsrfToken();
  const { runWithStepUp } = useStepUpAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [isLinking, setIsLinking] = useState(false);
  // State alone would let a second click through before the re-render that disables the buttons
  const isLinkingRef = useRef(false);
  const linkSearchParams = getLinkSearchParams();

  const linkError = searchParams.get(LINK_ERROR_PARAM);
  useEffect(() => {
    if (!linkError) {
      return;
    }
    fireToast({
      message:
        linkError === STEP_UP_AUTH_REQUIRED_ERROR_TYPE
          ? 'Your account was not linked because your identity verification expired or was already used. Verify your identity and try again.'
          : 'Your account was not linked. Try again or file a support ticket for assistance.',
      type: 'warning',
    });
    setSearchParams(
      (prior) => {
        prior.delete(LINK_ERROR_PARAM);
        return prior;
      },
      { replace: true },
    );
  }, [linkError, setSearchParams]);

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

  // Pressing Back at the provider can restore this page from the back/forward cache with the guard still set
  // from the submit that left it, which would leave the link buttons disabled until a reload.
  useEffect(() => {
    function handlePageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        isLinkingRef.current = false;
        setIsLinking(false);
      }
    }
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  /**
   * Linking hands the browser to the provider and back, so the identity check happens first and its grant travels with
   * the form post (the server checks it again when the provider redirects back).
   */
  async function handleLinkSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isLinkingRef.current) {
      return;
    }
    const form = event.currentTarget;
    isLinkingRef.current = true;
    setIsLinking(true);
    try {
      const stepUpNonce = await runWithStepUp(async ({ stepUpNonce }) => {
        await checkStepUpGrant(stepUpNonce);
        return stepUpNonce;
      }, MANAGE_LINKED_ACCOUNTS_STEP_UP);
      (form.elements.namedItem('stepUpNonce') as HTMLInputElement).value = stepUpNonce ?? '';
      // Submitting the form element directly skips this handler, so it does not loop. The guard is left on:
      // the browser is leaving for the provider, and a second submit would start a second link.
      form.submit();
    } catch (ex) {
      isLinkingRef.current = false;
      setIsLinking(false);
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
              action={`${providers.google.signinUrl}?${linkSearchParams}`}
              method="POST"
              onSubmit={handleLinkSubmit}
            >
              <input type="hidden" name="csrfToken" value={csrfToken} />
              <input type="hidden" name="stepUpNonce" defaultValue="" />
              <input type="hidden" name="callbackUrl" value={providers.google.callbackUrl} />
              <button
                type="submit"
                className="slds-button slds-button_neutral slds-m-top_small slds-m-right_smal slds-button_stretch"
                disabled={isLinking}
              >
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
              action={`${providers.salesforce.signinUrl}?${linkSearchParams}`}
              method="POST"
              onSubmit={handleLinkSubmit}
            >
              <input type="hidden" name="csrfToken" value={csrfToken} />
              <input type="hidden" name="stepUpNonce" defaultValue="" />
              <input type="hidden" name="callbackUrl" value={providers.salesforce.callbackUrl} />
              <button type="submit" className="slds-button slds-button_neutral slds-m-top_small slds-button_stretch" disabled={isLinking}>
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
