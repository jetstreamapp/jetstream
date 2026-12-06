import { css } from '@emotion/react';
import { createInvitation, StepUpCancelledError } from '@jetstream/shared/data';
import { getErrorMessage, SsoRequirementConfig } from '@jetstream/shared/utils';
import { Maybe, TEAM_MEMBER_ROLE_BILLING, TeamAccessProfile, TeamInviteUserFacing, TeamMemberRole } from '@jetstream/types';
import { ariaDisabledButtonProps, Input, Modal, ScopedNotification, Spinner } from '@jetstream/ui';
import { useStepUpAuth } from '@jetstream/ui-core';
import { useState } from 'react';
import { getDefaultAccessProfileId } from './access-profiles/access-profile.utils';
import { TeamAccessProfileDropdown } from './access-profiles/TeamAccessProfileDropdown';
import { getSsoInviteWarning } from './team-member-invite.utils';
import { evaluateSeatGate, SeatGate } from './team-seats/seat-gate';
import { SEAT_CHANGE_NOTICE_ID, SeatChangeNotice } from './team-seats/SeatChangeNotice';
import { needsSeat } from './team-seats/team-seats.utils';
import { TEAM_INVITE_ROLE_STEP_UP } from './team-step-up-prompts';
import { TeamMemberRoleDropdown } from './TeamMemberRoleDropdown';

interface TeamMemberInviteModalProps {
  teamId: string;
  accessProfiles: TeamAccessProfile[];
  canAssignAccessProfile: boolean;
  userRole: TeamMemberRole;
  seatGate: SeatGate;
  ssoConfig: Maybe<SsoRequirementConfig>;
  verifiedDomains: string[];
  onClose: (invitations?: TeamInviteUserFacing[]) => void;
}

export function TeamMemberInviteModal({
  teamId,
  accessProfiles,
  canAssignAccessProfile,
  userRole,
  seatGate,
  ssoConfig,
  verifiedDomains,
  onClose,
}: TeamMemberInviteModalProps) {
  const [email, setEmail] = useState('');
  const [invalidEmail, setInvalidEmail] = useState(false);
  const [role, setRole] = useState<TeamMemberRole>('MEMBER');
  const [accessProfileId, setAccessProfileId] = useState<string | null>(() => getDefaultAccessProfileId(accessProfiles));

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { runWithStepUp } = useStepUpAuth();

  const requiresSeat = needsSeat(role);
  const seatEvaluation = evaluateSeatGate(seatGate, { requiresSeat });
  const { seatBlocked } = seatEvaluation;
  // Checked on blur like the address itself: while typing, every partial domain ("a", "ac", ...) is unverified, so a
  // live check flashes the warning on and off and makes screen readers re-read it for every keystroke
  const [checkedEmail, setCheckedEmail] = useState('');
  const ssoWarning = getSsoInviteWarning({ email: checkedEmail, role, ssoConfig, verifiedDomains });

  const handleInvite = async () => {
    // Enter in a field submits the form without going through the aria-disabled button's guarded click
    if (loading) {
      return;
    }
    setErrorMessage(null);
    setLoading(true);
    try {
      // Only admins choose a profile, everyone else's invitations receive the team default on the server. The picker is
      // hidden for billing invitations, so a choice made before switching to Billing is not sent.
      const invitation = {
        email,
        role,
        accessProfileId: canAssignAccessProfile && role !== TEAM_MEMBER_ROLE_BILLING ? accessProfileId : undefined,
      };
      // The server only asks for the identity prompt when the role is Admin or Billing
      const invitations = await runWithStepUp(
        ({ stepUpNonce }) => createInvitation(teamId, invitation, stepUpNonce),
        TEAM_INVITE_ROLE_STEP_UP,
      );
      onClose(invitations);
    } catch (ex) {
      // Dismissing the identity prompt is not a failure: the modal stays open with what was entered
      if (ex instanceof StepUpCancelledError) {
        return;
      }
      setErrorMessage(getErrorMessage(ex));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      testId="team-member-invite-modal"
      header="Invite Team Member"
      onClose={onClose}
      footer={
        <>
          <button className="slds-button slds-button_neutral" onClick={() => onClose()} disabled={loading}>
            Cancel
          </button>
          {/* The form's onSubmit owns the invite (a click here submits the form) — the old onClick made a
              mouse click fire it twice; aria-disabled keeps focus while the submit disables the button */}
          <button
            type="submit"
            form="team-member-invite-form"
            className="slds-button slds-button_brand slds-is-relative"
            aria-describedby={seatBlocked ? SEAT_CHANGE_NOTICE_ID : undefined}
            {...ariaDisabledButtonProps(!email || loading || seatBlocked, () => {})}
          >
            Send Invitation
            {loading && <Spinner className="slds-spinner slds-spinner_small" />}
          </button>
        </>
      }
    >
      <SeatChangeNotice seatGate={seatGate} evaluation={seatEvaluation} requiresSeat={requiresSeat} consumption="reserves" />
      <form
        id="team-member-invite-form"
        onSubmit={(event) => {
          event.preventDefault();
          // Enter can submit while the field is still focused, before blur has had a chance to run the SSO check
          setCheckedEmail(email);
          if (invalidEmail || !email || seatBlocked) {
            setInvalidEmail(!email || invalidEmail);
            return;
          }
          handleInvite();
        }}
        css={css`
          min-height: 200px;
        `}
      >
        {errorMessage && (
          <ScopedNotification theme="error" className="slds-m-bottom_small">
            {errorMessage}
          </ScopedNotification>
        )}
        {ssoWarning && (
          <ScopedNotification theme="warning" className="slds-m-bottom_small">
            {ssoWarning}
          </ScopedNotification>
        )}

        <TeamMemberRoleDropdown role={role} disabled={loading} limitBasedOnCurrentRole={userRole} onChange={(value) => setRole(value)} />

        <Input
          id="invite-email"
          label="Email Address"
          isRequired
          hasError={invalidEmail}
          errorMessageId="email-error"
          errorMessage="Please enter a valid email address"
        >
          <input
            id="invite-email"
            className="slds-input"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              // An edit invalidates the last check; it re-runs on blur or submit instead of flashing per keystroke
              setCheckedEmail('');
            }}
            disabled={loading}
            maxLength={255}
            type="email"
            placeholder="Enter email address"
            onBlur={() => {
              setInvalidEmail(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
              setCheckedEmail(email);
            }}
            onFocus={() => setInvalidEmail(false)}
            aria-invalid={invalidEmail}
            aria-describedby={invalidEmail ? 'email-error' : undefined}
            name="email"
            autoComplete="off"
            required
          />
        </Input>

        {canAssignAccessProfile && role !== TEAM_MEMBER_ROLE_BILLING && (
          <TeamAccessProfileDropdown
            accessProfiles={accessProfiles}
            accessProfileId={accessProfileId}
            disabled={loading}
            onChange={setAccessProfileId}
          />
        )}
      </form>
    </Modal>
  );
}
