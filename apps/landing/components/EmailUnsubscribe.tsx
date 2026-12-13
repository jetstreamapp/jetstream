import { ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { ROUTES } from '../utils/environment';
import Alert from './Alert';

type SubscriptionState = 'unknown' | 'unsubscribed' | 'resubscribed';

const INVALID_LINK_MESSAGE = 'This link is invalid or has expired. Log in to Jetstream to change your email settings.';
const FAILED_MESSAGE = 'Something went wrong and your email settings were not changed. Try again in a few minutes.';
const TOO_MANY_REQUESTS_MESSAGE = 'Too many attempts. Try again in a few minutes.';

/**
 * This site is a static export, so the page is prerendered with no query string and `router.query`
 * stays empty until the client router is ready. Nothing is mounted until then - reading the token
 * any earlier always yields an empty string.
 */
export function EmailUnsubscribe() {
  const router = useRouter();

  if (!router.isReady) {
    return null;
  }

  return <EmailUnsubscribeContent />;
}

/**
 * Landing page for the unsubscribe link in notification emails.
 *
 * The page only renders on load - the change is a POST behind an explicit click. Mail scanners and
 * link prefetchers follow URLs in email, so unsubscribing on load would let them opt people out of
 * emails they never chose to stop.
 */
function EmailUnsubscribeContent() {
  const router = useRouter();
  // Captured once and held, because the token is stripped from the URL as soon as it is read
  const [token] = useState(() => (typeof router.query.token === 'string' ? router.query.token : ''));
  const [subscriptionState, setSubscriptionState] = useState<SubscriptionState>('unknown');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(token ? null : INVALID_LINK_MESSAGE);

  // Keeps the token out of browser history and screen shares once it is held in memory
  useEffect(() => {
    if (typeof window === 'undefined' || !window.history?.replaceState) {
      return;
    }
    const url = new URL(window.location.href);
    if (url.searchParams.has('token')) {
      url.searchParams.delete('token');
      window.history.replaceState(null, '', url.toString());
    }
  }, []);

  async function updateSubscription(enabled: boolean) {
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const response = await fetch(ROUTES.AUTH.api_email_unsubscribe, {
        method: 'POST',
        // The signed token is the only authorization - no cookies are needed or sent
        credentials: 'omit',
        body: JSON.stringify({ token, enabled }),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      });

      if (response.status === 429) {
        setErrorMessage(TOO_MANY_REQUESTS_MESSAGE);
        return;
      }
      if (!response.ok) {
        setErrorMessage(response.status === 400 ? INVALID_LINK_MESSAGE : FAILED_MESSAGE);
        return;
      }
      setSubscriptionState(enabled ? 'resubscribed' : 'unsubscribed');
    } catch {
      setErrorMessage(FAILED_MESSAGE);
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <>
      <Head>
        {/* Keeps the token out of Referer headers on any outbound request from this page. */}
        <meta name="referrer" content="no-referrer" />
      </Head>
      <div className="flex min-h-full flex-1 flex-col justify-center px-6 py-12 lg:px-8">
        <div className="sm:mx-auto sm:w-full sm:max-w-sm">
          <Link href={ROUTES.HOME}>
            <img alt="Jetstream" src="/assets/images/jetstream-logo.svg" className="mx-auto h-10 w-auto" />
          </Link>
          <h2 className="mt-10 text-center text-2xl font-bold leading-9 tracking-tight text-gray-900">
            Salesforce org connection reminder emails
          </h2>
        </div>

        <div className="mt-10 space-y-6 sm:mx-auto sm:w-full sm:max-w-sm">
          {errorMessage && <Alert type="error" message={errorMessage} />}

          {subscriptionState === 'unknown' && (
            <>
              <p className="text-sm text-gray-700">
                Jetstream emails you before a Salesforce org connection ends after {ORG_INACTIVITY_EXPIRATION_DAYS} days without use.
                Turning these emails off does not keep your connections active - they still end, and Jetstream still shows a warning in the
                app.
              </p>
              <button
                type="button"
                disabled={isSubmitting || !token}
                onClick={() => updateSubscription(false)}
                className="flex w-full justify-center rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold leading-6 text-white shadow-sm hover:bg-blue-500 disabled:opacity-50"
              >
                {isSubmitting ? 'Turning off...' : 'Turn off these emails'}
              </button>
            </>
          )}

          {subscriptionState === 'unsubscribed' && (
            <>
              <p className="text-center text-sm text-gray-700" role="status">
                These emails are turned off. You will not get reminders before a Salesforce org connection ends.
              </p>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => updateSubscription(true)}
                className="flex w-full justify-center rounded-md bg-white px-3 py-1.5 text-sm font-semibold leading-6 text-gray-900 shadow-sm ring-1 ring-inset ring-gray-300 hover:bg-gray-50 disabled:opacity-50"
              >
                {isSubmitting ? 'Turning on...' : 'Turn these emails back on'}
              </button>
            </>
          )}

          {subscriptionState === 'resubscribed' && (
            <p className="text-center text-sm text-gray-700" role="status">
              These emails are turned back on. You will get reminders before a Salesforce org connection ends.
            </p>
          )}

          <p className="text-center text-sm text-gray-500">
            You can change this at any time in{' '}
            <a href="/app/settings#notifications" className="font-semibold text-blue-600 hover:text-blue-500">
              Jetstream Settings
            </a>
            .
          </p>
        </div>
      </div>
    </>
  );
}
