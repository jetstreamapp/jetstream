import { AddOrgError, Maybe, SALESFORCE_OAUTH_ERROR_APP_NOT_INSTALLED } from '@jetstream/types';
import { ScopedNotification } from '@jetstream/ui';
import { getPackageInstallTarget } from './salesforce-oauth-client.utils';

const APP_NOT_INSTALLED_FALLBACK_MESSAGE = 'The Jetstream external client app package is not installed in this org.';

export interface OauthClientErrorNoticeProps {
  /** A failed attempt with the external client app, see `isRecoverableAddOrgError` */
  error: AddOrgError;
  /** Login url of the org that was attempted, so the install links can be built for that org */
  loginUrl: Maybe<string>;
  /** Whether the org is a sandbox, when that is known for certain. Otherwise it is read from the login url. */
  orgIsSandbox?: Maybe<boolean>;
  className?: string;
  /**
   * Offers the connected app as the way to finish what the user was doing. Left out when the org is still connected,
   * since there is nothing to recover from.
   */
  retry?: {
    label: string;
    buttonClassName?: string;
    disabled?: boolean;
    onRetryWithConnectedApp: () => void;
  };
}

/**
 * Explains why an org could not be connected with the external client app, and what to do about it: the connected
 * app to keep working now, and the package install to use the external client app later.
 * The reason is shown as it was reported, since Salesforce does not always say whether the package is missing or the
 * user has not been given access to the app.
 */
export function OauthClientErrorNotice({ error, loginUrl, orgIsSandbox, className, retry }: OauthClientErrorNoticeProps) {
  const { isSandbox, installDocsUrl, askAdminDocsUrl } = getPackageInstallTarget(loginUrl, orgIsSandbox);

  return (
    <div className={className}>
      <ScopedNotification theme="warning">
        {error.error === SALESFORCE_OAUTH_ERROR_APP_NOT_INSTALLED ? (
          <>
            <p>{error.message || APP_NOT_INSTALLED_FALLBACK_MESSAGE}</p>
            <p className="slds-m-top_xx-small">
              {isSandbox
                ? 'A Salesforce admin can install it in this sandbox, or in production and then refresh the sandbox.'
                : 'A Salesforce admin can install it in production, which also covers sandboxes created or refreshed afterwards.'}
            </p>
            <p className="slds-m-top_xx-small">
              <a href={installDocsUrl} target="_blank" rel="noopener noreferrer">
                Get the install link
              </a>
              {' · '}
              <a href={askAdminDocsUrl} target="_blank" rel="noopener noreferrer">
                Copy a request for your admin
              </a>
            </p>
          </>
        ) : (
          'The external client app is not available for this connection right now.'
        )}
      </ScopedNotification>
      {/* Kept outside the notification, which restyles any button inside it as a link */}
      {retry && (
        <button
          className={retry.buttonClassName || 'slds-button slds-button_brand slds-m-top_x-small'}
          onClick={retry.onRetryWithConnectedApp}
          disabled={retry.disabled}
        >
          {retry.label}
        </button>
      )}
    </div>
  );
}
