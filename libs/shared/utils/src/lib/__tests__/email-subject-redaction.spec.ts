import { describe, expect, it } from 'vitest';
import { redactVerificationCodeFromSubject } from '../email-subject-redaction';

describe('redactVerificationCodeFromSubject', () => {
  it.each([
    ['Verify your email on Jetstream - 123456', 'Verify your email on Jetstream'],
    ['Verify your identity on Jetstream - 654321', 'Verify your identity on Jetstream'],
    ['\tVerify your email on Jetstream - 123456  ', 'Verify your email on Jetstream'],
    ['Verify your identity on Jetstream - ABCD-1234', 'Verify your identity on Jetstream'],
  ])('removes the code from "%s"', (subject, expected) => {
    expect(redactVerificationCodeFromSubject(subject)).toBe(expected);
  });

  it.each([
    'Reset your password on Jetstream',
    "You're Invited to Join a Team on Jetstream",
    'Confirm your new Jetstream email address',
    'Verify your email on Jetstream',
  ])('leaves "%s" unchanged', (subject) => {
    expect(redactVerificationCodeFromSubject(subject)).toBe(subject);
  });

  it('passes through empty values so optional webhook headers stay optional', () => {
    expect(redactVerificationCodeFromSubject(undefined)).toBeUndefined();
    expect(redactVerificationCodeFromSubject(null)).toBeNull();
    expect(redactVerificationCodeFromSubject('')).toBe('');
  });
});
