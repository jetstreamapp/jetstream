/**
 * Verification and step-up emails put the one-time code in the subject so it is visible in the inbox
 * notification. Subjects are also persisted (email activity and delivery webhook events), so the code
 * is stripped before storage while the message that is actually delivered is left untouched.
 */
const VERIFICATION_SUBJECT_PATTERN = /^\s*(Verify your (?:email|identity) on Jetstream)\s+-\s+\S+\s*$/i;

export function redactVerificationCodeFromSubject<T extends string | null | undefined>(subject: T): T {
  if (!subject) {
    return subject;
  }
  return subject.replace(VERIFICATION_SUBJECT_PATTERN, '$1') as T;
}
