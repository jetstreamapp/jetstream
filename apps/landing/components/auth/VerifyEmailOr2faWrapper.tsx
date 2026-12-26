import { getAuthErrorMessage } from '@jetstream/shared/constants';
import { useRouter } from 'next/router';
import { useEffect } from 'react';
import { useCsrfToken, useUserProfile } from '../../hooks/auth.hooks';
import { ENVIRONMENT, ROUTES } from '../../utils/environment';
import Alert from '../Alert';
import { VerifyEmailOr2fa } from './VerifyEmailOr2fa';

export function VerifyEmailOr2faWrapper() {
  const router = useRouter();
  const { isLoading, isVerificationExpired, email, pendingVerifications, isLoggedIn, canRememberDevice } = useUserProfile();
  const { csrfToken, csrfTokenError: error } = useCsrfToken();

  useEffect(() => {
    if (isLoading) {
      return;
    }
    if (isLoggedIn && (!pendingVerifications || !pendingVerifications?.length)) {
      // user is logged in and has no pending verification
      window.location.href = ENVIRONMENT.CLIENT_URL;
    } else if (!pendingVerifications || !pendingVerifications?.length || isVerificationExpired) {
      // user is not logged in and has no pending verification
      router.push(`${ROUTES.AUTH.login}`);
    }
  }, [isLoading, isLoggedIn, isVerificationExpired, pendingVerifications, router]);

  if (error) {
    return (
      <div className="flex min-h-full flex-1 flex-col justify-center px-6 py-12 lg:px-8">
        <Alert message={getAuthErrorMessage(error)} />
      </div>
    );
  }

  // TODO: show loading indicator here instead
  if (isLoading || !csrfToken || !pendingVerifications) {
    return null;
  }

  return (
    <VerifyEmailOr2fa
      csrfToken={csrfToken}
      email={email}
      pendingVerifications={pendingVerifications}
      canRememberDevice={canRememberDevice}
    />
  );
}
