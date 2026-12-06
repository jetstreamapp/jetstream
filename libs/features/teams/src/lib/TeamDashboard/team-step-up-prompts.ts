import type { StepUpPurpose } from '@jetstream/auth/types';

/**
 * Prompt copy for each team change that asks the admin to verify their identity first: the ones that change how
 * members sign in or who administers the team.
 */
interface TeamStepUpPrompt {
  purpose: StepUpPurpose;
  header: string;
  description: string;
}

export const TEAM_LOGIN_STEP_UP: TeamStepUpPrompt = {
  purpose: 'MANAGE_TEAM_LOGIN',
  header: "Confirm it's you",
  description: "Changing your team's login configuration requires verifying your identity first.",
};

export const TEAM_SSO_STEP_UP: TeamStepUpPrompt = {
  purpose: 'MANAGE_TEAM_SSO',
  header: "Confirm it's you",
  description: "Changing your team's single sign-on configuration requires verifying your identity first.",
};

export const TEAM_DOMAIN_STEP_UP: TeamStepUpPrompt = {
  purpose: 'MANAGE_TEAM_SSO',
  header: "Confirm it's you",
  description: "Changing your team's verified domains requires verifying your identity first.",
};

export const TEAM_INVITE_ROLE_STEP_UP: TeamStepUpPrompt = {
  purpose: 'MANAGE_TEAM_MEMBERS',
  header: "Confirm it's you",
  description: 'Inviting an admin or billing member requires verifying your identity first.',
};

export const TEAM_MEMBER_ROLE_STEP_UP: TeamStepUpPrompt = {
  purpose: 'MANAGE_TEAM_MEMBERS',
  header: "Confirm it's you",
  description: "Changing a team member's role or reactivating a member requires verifying your identity first.",
};
