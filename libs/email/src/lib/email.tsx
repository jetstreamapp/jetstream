import { ENV, logger, sendEmail } from '@jetstream/api-config';
import { getErrorMessageAndStackObj, pluralizeFromNumber } from '@jetstream/shared/utils';
import { Maybe } from '@jetstream/types';
import { render } from '@react-email/render';
import React, { JSX } from 'react';
import { CloudflareSecurityAlertEmail, CloudflareSecurityAlertEmailProps } from './email-templates/admin/CloudflareSecurityAlertEmail';
import { StatsSummaryEmail, StatsSummaryEmailProps } from './email-templates/admin/StatsSummaryEmail';
import {
  AuthenticationChangeConfirmationEmail,
  AuthenticationChangeConfirmationEmailProps,
} from './email-templates/auth/AuthenticationChangeConfirmationEmail';
import { EmailChangeRequestedEmail } from './email-templates/auth/EmailChangeRequestedEmail';
import { EmailChangeVerifyEmail } from './email-templates/auth/EmailChangeVerifyEmail';
import { ExistingAccountSignupEmail } from './email-templates/auth/ExistingAccountSignupEmail';
import { GenericEmail } from './email-templates/auth/GenericEmail';
import { PasswordResetConfirmationEmail } from './email-templates/auth/PasswordResetConfirmationEmail';
import { PasswordResetEmail } from './email-templates/auth/PasswordResetEmail';
import { SsoCertificateExpirationEmail, SsoCertificateExpirationEmailProps } from './email-templates/auth/SsoCertificateExpirationEmail';
import { TeamInvitation } from './email-templates/auth/TeamInvitationEmail';
import { TwoStepVerificationEmail } from './email-templates/auth/TwoStepVerificationEmail';
import { VerifyEmail } from './email-templates/auth/VerifyEmail';
import { WelcomeEmail } from './email-templates/auth/WelcomeEmail';
import { WelcomeToProEmail } from './email-templates/auth/WelcomeToProEmail';
import { OrgExpirationWarningEmail } from './email-templates/org/OrgExpirationWarningEmail';
import { createEmailUnsubscribeToken } from './email-unsubscribe-token';

function renderComponent(component: JSX.Element) {
  return Promise.all([render(component, { plainText: false }), render(component, { plainText: true })]);
}

/** Throws when the email could not be sent, since it is the only place the feedback goes */
export async function sendUserFeedbackEmail(
  emailAddress: string,
  userId: string,
  content: string[],
  feedbackContent: string,
  attachment?: Parameters<typeof sendEmail>[0]['attachment'],
) {
  try {
    let preview = feedbackContent.length > 100 ? `${feedbackContent.slice(0, 100)}...` : feedbackContent;
    preview = preview.replace(/\r?\n|\r/g, ' '); // Replace newlines with spaces for better email preview display
    const component = <GenericEmail heading="User submitted feedback" preview={preview} segments={[userId, ...content]} />;
    const [html, text] = await renderComponent(component);

    await sendEmail({
      to: emailAddress,
      subject: `User submitted feedback - ${new Date().getTime()}`,
      text,
      html,
      attachment,
    });
  } catch (error) {
    logger.error({ ...getErrorMessageAndStackObj(error) }, 'Error sending user feedback email');
    throw error;
  }
}

export async function sendWelcomeEmail(emailAddress: string) {
  try {
    const component = <WelcomeEmail />;
    const [html, text] = await renderComponent(component);

    await sendEmail({
      to: emailAddress,
      subject: 'Welcome to Jetstream',
      text,
      html,
    });
  } catch (error) {
    logger.error({ ...getErrorMessageAndStackObj(error) }, 'Error sending welcome email');
  }
}

export async function sendWelcomeToProEmail(emailAddress: string) {
  try {
    const component = <WelcomeToProEmail />;
    const [html, text] = await renderComponent(component);

    await sendEmail({
      to: emailAddress,
      subject: 'Welcome to Jetstream Pro!',
      text,
      html,
    });
  } catch (error) {
    logger.error({ ...getErrorMessageAndStackObj(error) }, 'Error sending welcome to pro email');
  }
}

export async function sendGoodbyeEmail(emailAddress: string, billingPortalLinkText?: Maybe<string>) {
  const component = (
    <GenericEmail
      heading="We're sorry to see you go!"
      segments={[
        `We hope that you will give us a try in the future.`,
        `If you have any feedback on how we can improve or why Jetstream wasn't the right tool for you, please let us know by replying to this email.`,
        billingPortalLinkText || '',
      ]}
    />
  );
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject: `We're sorry to see you go!`,
    text,
    html,
  });
}

export async function sendInternalAccountDeletionEmail(userId: string, reason?: Maybe<string>, billingResults?: Maybe<string>) {
  const component = (
    <GenericEmail
      heading="Account deleted"
      preview="Account deleted"
      segments={[
        `The user ${userId} was deleted.`,
        reason || 'No reason was provided.',
        billingResults || 'No billing results were provided.',
      ]}
    />
  );
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: ENV.JETSTREAM_EMAIL_REPLY_TO,
    subject: `Jetstream account deleted`,
    text,
    html,
  });
}

export async function sendEmailVerification(emailAddress: string, code: string, expHours: number) {
  const component = <VerifyEmail baseUrl={ENV.JETSTREAM_SERVER_URL} expHours={expHours} validationCode={code} />;
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject: `Verify your email on Jetstream - ${code}`,
    text,
    html,
  });
}

export async function sendExistingAccountSignupNotice(emailAddress: string) {
  const component = <ExistingAccountSignupEmail baseUrl={ENV.JETSTREAM_SERVER_URL} emailAddress={emailAddress} />;
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject: 'You already have a Jetstream account',
    text,
    html,
  });
}

export async function sendVerificationCode(emailAddress: string, code: string, expMinutes: number) {
  const component = <TwoStepVerificationEmail baseUrl={ENV.JETSTREAM_SERVER_URL} expMinutes={expMinutes} validationCode={code} />;
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject: `Verify your identity on Jetstream - ${code}`,
    text,
    html,
  });
}

export async function sendPasswordReset(emailAddress: string, code: string, expMinutes: number) {
  const component = (
    <PasswordResetEmail baseUrl={ENV.JETSTREAM_SERVER_URL} expMinutes={expMinutes} validationCode={code} emailAddress={emailAddress} />
  );
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject: 'Reset your password on Jetstream',
    text,
    html,
  });
}

export async function sendPasswordResetConfirmation(emailAddress: string) {
  const component = <PasswordResetConfirmationEmail />;
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject: 'Jetstream password reset confirmation',
    text,
    html,
  });
}

/**
 * Sent to the NEW address to prove the requester controls that mailbox.
 *
 * Keep the link token in the body. Email activity and delivery webhooks retain subjects,
 * with verification codes redacted before storage.
 */
export async function sendEmailChangeVerification(
  emailAddress: string,
  { token, currentEmailMasked, expMinutes }: { token: string; currentEmailMasked: string; expMinutes: number },
) {
  const component = (
    <EmailChangeVerifyEmail
      baseUrl={ENV.JETSTREAM_SERVER_URL}
      token={token}
      currentEmailMasked={currentEmailMasked}
      expMinutes={expMinutes}
    />
  );
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject: 'Confirm your new Jetstream email address',
    text,
    html,
  });
}

/** Sent to the OLD address so the account holder can spot - and stop - a change they did not make. */
export async function sendEmailChangeRequestedNotice(
  emailAddress: string,
  { newEmail, cancelToken, expMinutes }: { newEmail: string; cancelToken: string; expMinutes: number },
) {
  const component = (
    <EmailChangeRequestedEmail baseUrl={ENV.JETSTREAM_SERVER_URL} newEmail={newEmail} cancelToken={cancelToken} expMinutes={expMinutes} />
  );
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject: 'A change to your Jetstream email address was requested',
    text,
    html,
  });
}

export async function sendAuthenticationChangeConfirmation(
  emailAddress: string,
  subject: string,
  props: AuthenticationChangeConfirmationEmailProps,
) {
  const component = <AuthenticationChangeConfirmationEmail {...props} />;
  const [html, text] = await renderComponent(component);

  await sendEmail({
    to: emailAddress,
    subject,
    text,
    html,
  });
}

/** Throws when the email could not be sent, so callers can tell the admin the invitee was not notified */
export async function sendTeamInviteEmail({
  emailAddress,
  teamId,
  teamName,
  token,
  expiresInDays,
}: {
  emailAddress: string;
  teamId: string;
  teamName: string;
  token: string;
  expiresInDays: number;
}) {
  try {
    const component = (
      <TeamInvitation
        baseUrl={ENV.JETSTREAM_SERVER_URL}
        teamId={teamId}
        teamName={teamName}
        token={token}
        email={emailAddress}
        expiresInDays={expiresInDays}
      />
    );
    const [html, text] = await renderComponent(component);

    await sendEmail({
      to: emailAddress,
      subject: `You're Invited to Join a Team on Jetstream`,
      text,
      html,
    });
  } catch (error) {
    logger.error({ ...getErrorMessageAndStackObj(error), teamId }, 'Error sending team invitation email');
    throw error;
  }
}

export async function sendStatsSummaryEmail({
  to,
  stats,
  securityResults,
  generatedAt,
}: {
  to: string;
} & StatsSummaryEmailProps) {
  try {
    const component = <StatsSummaryEmail stats={stats} securityResults={securityResults} generatedAt={generatedAt} />;
    const [html, text] = await renderComponent(component);

    const hasFindings = securityResults.some((result) => result.rows.length > 0);
    const hasFailedChecks = securityResults.some((result) => result.failed);
    const alerts = [hasFindings && 'Security Findings Detected', hasFailedChecks && 'Security Checks Failed'].filter(Boolean);
    const subject =
      alerts.length > 0 ? `⚠ Jetstream Stats Summary — ${alerts.join(', ')} (${generatedAt})` : `Jetstream Stats Summary — ${generatedAt}`;

    await sendEmail({ to, subject, text, html });
  } catch (error) {
    logger.error({ ...getErrorMessageAndStackObj(error) }, 'Error sending stats summary email');
    // This email is the only output of its cron job, so the job has to know it was not delivered
    throw error;
  }
}

/**
 * Substring that appears in every Cloudflare WAF spike alert email subject.
 * Exported so the cron-task spike detector can query `email_activity` for cooldown without
 * duplicating the literal — keeping the email subject and the cooldown query in lockstep.
 */
export const CLOUDFLARE_SPIKE_SUBJECT_FRAGMENT = 'WAF spike detected';

export async function sendCloudflareSecurityAlertEmail({
  to,
  ...props
}: {
  to: string;
} & CloudflareSecurityAlertEmailProps) {
  try {
    const component = <CloudflareSecurityAlertEmail {...props} />;
    const [html, text] = await renderComponent(component);

    const subject =
      props.mode === 'spike'
        ? `⚠ Jetstream Security Alert — ${CLOUDFLARE_SPIKE_SUBJECT_FRAGMENT} (${props.generatedAt})`
        : `${props.incompleteZones?.length ? '⚠ Incomplete Data — ' : ''}Jetstream WAF Daily Digest — ${props.generatedAt}`;

    await sendEmail({ to, subject, text, html });
  } catch (error) {
    logger.error({ ...getErrorMessageAndStackObj(error) }, 'Error sending Cloudflare security alert email');
    // This email is the only output of its cron jobs, so they have to know it was not delivered
    throw error;
  }
}

/**
 * Failures propagate rather than being logged and swallowed. The cron puts an org's
 * notification schedule back when the send throws — swallowing the error would silently burn a threshold,
 * and with only a 7 day warning window that can consume the single actionable warning a user gets
 * before Salesforce ends the connection.
 */
export async function sendOrgExpirationWarningEmail({
  emailAddress,
  userId,
  orgs,
}: {
  emailAddress: string;
  /** Signed into the unsubscribe links, so the recipient can opt out without logging in */
  userId: string;
  orgs: Array<{ username: string; organizationId: string; instanceUrl: string; daysUntilExpiration: number }>;
}) {
  const unsubscribeToken = encodeURIComponent(createEmailUnsubscribeToken({ userId, scope: 'org-expiration' }));
  // The link in the body opens a page that asks for a click, so a mail scanner following it changes nothing
  const unsubscribeUrl = `${ENV.JETSTREAM_SERVER_URL}/unsubscribe/?token=${unsubscribeToken}`;
  const oneClickUnsubscribeUrl = `${ENV.JETSTREAM_SERVER_URL}/api/auth/email-unsubscribe?token=${unsubscribeToken}`;

  const component = <OrgExpirationWarningEmail orgs={orgs} loginUrl={`${ENV.JETSTREAM_SERVER_URL}/app`} unsubscribeUrl={unsubscribeUrl} />;
  const [html, text] = await renderComponent(component);

  const hasExpired = orgs.some((org) => org.daysUntilExpiration <= 0);
  const positiveDays = orgs.map((org) => org.daysUntilExpiration).filter((days) => days > 0);
  const minDays = positiveDays.length > 0 ? Math.min(...positiveDays) : 0;

  const subject = hasExpired
    ? 'Salesforce Org Connection Ended'
    : `Salesforce Org Connection Ending in ${minDays} ${pluralizeFromNumber('Day', minDays)}`;

  await sendEmail({
    to: emailAddress,
    subject,
    text,
    html,
    // RFC 8058 one-click unsubscribe: mail clients show their own unsubscribe button and POST to this URL
    'h:List-Unsubscribe': `<${oneClickUnsubscribeUrl}>`,
    'h:List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  });
}

/**
 * Unlike the other senders here, failures propagate rather than being logged and swallowed. The cron
 * only advances a team's reminder schedule once the send succeeds, so swallowing the error would
 * silently burn a threshold and leave admins unwarned about an SSO outage.
 */
export async function sendSsoCertificateExpirationEmail({
  emailAddress,
  ...props
}: { emailAddress: string } & Omit<SsoCertificateExpirationEmailProps, 'ssoSettingsUrl'>) {
  const component = <SsoCertificateExpirationEmail {...props} ssoSettingsUrl={`${ENV.JETSTREAM_SERVER_URL}/app/teams`} />;
  const [html, text] = await renderComponent(component);

  // `daysUntilExpiration` is only negative once the certificate is actually past its expiration
  // date — 0 is the final scheduled reminder, sent on the expiration date while it is still valid.
  const { daysUntilExpiration } = props;
  let subject: string;
  if (daysUntilExpiration < 0) {
    subject = 'Action Required: Your SSO Certificate Has Expired';
  } else if (daysUntilExpiration === 0) {
    subject = 'Action Required: Your SSO Certificate Expires Today';
  } else {
    subject = `Action Required: Your SSO Certificate Expires in ${daysUntilExpiration} ${pluralizeFromNumber('Day', daysUntilExpiration)}`;
  }

  await sendEmail({ to: emailAddress, subject, text, html });
}
