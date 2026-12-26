import { prisma } from '@jetstream/api-config';
import type { SessionData } from '@jetstream/auth/types';
import { requireRow, type Models } from '@jetstream/prisma';
import { HTTP } from '@jetstream/shared/constants';
import { groupByFlat } from '@jetstream/shared/utils';
import { AuthenticationPage, TeamDashboardPage } from '@jetstream/test/e2e-utils';
import { APIResponse, Page } from '@playwright/test';
import { expect, test } from '../../../fixtures/fixtures';

const baseUrl = process.env.NX_PUBLIC_SERVER_URL || process.env.JETSTREAM_SERVER_URL || 'http://localhost:3333';

test.beforeEach(async ({ page }) => {
  await page.goto('/app');
});

test.describe.configure({ mode: 'parallel' });

// Reset storage state for this file to avoid being authenticated
test.use({ storageState: { cookies: [], origins: [] } });

function getEmailLink({ baseUrl, email, teamId, token }: { baseUrl: string; email: string; teamId: string; token: string }) {
  const url = new URL(`${baseUrl}/redirect`);
  url.searchParams.set('action', 'team-invite');
  url.searchParams.set('email', email);
  url.searchParams.set('teamId', teamId);
  url.searchParams.set('token', token);
  url.searchParams.set('redirectUrl', `/app/teams/invite?teamId=${teamId}&token=${token}`);
  return url.toString();
}

async function enrollInTotp(page: Page, password: string) {
  // Identity is verified when enrollment starts, before the secret is shown
  await page.getByRole('button', { name: 'Set Up' }).click();
  const authenticationPage = new AuthenticationPage(page);
  await authenticationPage.completeStepUpWithPassword(password);
  const secret = await page.getByTestId('totp-secret').innerText();
  await page.getByTestId('settings-page').getByRole('textbox').click();
  const code = await authenticationPage.generateUnusedTotpCode(secret);
  await page.getByTestId('settings-page').getByRole('textbox').fill(code);
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: 'Authenticator App Active' }).getByText('Active', { exact: true })).toBeVisible();

  return secret;
}

test.describe('Team Dashboard', () => {
  test.beforeEach(async ({ page, authenticationPage }) => {
    await page.goto('/');
  });

  test('Team dashboard access', async ({ teamDashboardPage, teamCreationUtils3Users: teamCreationUtils, page }) => {
    const { adminUser, team } = teamCreationUtils;
    const [member1, member2, billingMember1] = teamCreationUtils.members;

    await test.step('Go to team dashboard', async () => {
      await teamDashboardPage.goToTeamDashboardPage();

      expect(page.getByRole('heading', { name: 'Team Dashboard' })).toBeTruthy();
    });

    await test.step('Verify team name and login configuration is visible', async () => {
      await expect(page.getByText(team.name)).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Login Configuration' })).toBeVisible();
    });

    await test.step('Verify User Header Actions', async () => {
      await expect(teamDashboardPage.viewAuthActivityButton).toBeVisible();
      await expect(teamDashboardPage.viewUserSessionsButton).toBeVisible();
      await expect(teamDashboardPage.addTeamMemberButton).toBeVisible();
    });

    await test.step('Verify team members', async () => {
      const row = page.getByTestId(`team-member-row-${adminUser.teamMembership.user.email}`);
      await expect(row.getByText(adminUser.teamMembership.user.name, { exact: true })).toBeVisible();
      await expect(row.getByText(adminUser.teamMembership.user.email, { exact: true })).toBeVisible();
      await expect(row.getByTestId('user-row-actions')).toHaveCount(0); // Actions for current user are not available
      await expect(row.getByText('Username/Password')).toBeVisible();
      await expect(row.getByText('Admin')).toBeVisible();
      await expect(row.getByText('Active')).toBeVisible();

      const row1 = page.getByTestId(`team-member-row-${member1.teamMembership.user.email}`);
      await expect(row1.getByText(member1.teamMembership.user.name, { exact: true })).toBeVisible();
      await expect(row1.getByText(member1.teamMembership.user.email, { exact: true })).toBeVisible();
      await expect(row1.getByTestId('user-row-actions')).toBeVisible();
      await expect(row1.getByText('Username/Password')).toBeVisible();
      await expect(row1.getByText('Member')).toBeVisible();
      await expect(row1.getByText('Active')).toBeVisible();

      const row2 = page.getByTestId(`team-member-row-${member2.teamMembership.user.email}`);
      await expect(row2.getByText(member2.teamMembership.user.name, { exact: true })).toBeVisible();
      await expect(row2.getByText(member2.teamMembership.user.email, { exact: true })).toBeVisible();
      await expect(row2.getByTestId('user-row-actions')).toBeVisible();
      await expect(row2.getByText('Username/Password')).toBeVisible();
      await expect(row2.getByText('Member')).toBeVisible();
      await expect(row2.getByText('Active')).toBeVisible();

      const row3 = page.getByTestId(`team-member-row-${billingMember1.teamMembership.user.email}`);
      await expect(row3.getByText(billingMember1.teamMembership.user.name, { exact: true })).toBeVisible();
      await expect(row3.getByText(billingMember1.teamMembership.user.email, { exact: true })).toBeVisible();
      await expect(row3.getByTestId('user-row-actions')).toBeVisible();
      await expect(row3.getByText('Username/Password')).toBeVisible();
      await expect(row3.getByText('Billing')).toBeVisible();
      await expect(row3.getByText('Active')).toBeVisible();
    });

    await test.step('Verify login configuration', async () => {
      await expect(page.getByText(team.name)).toBeVisible();
      await expect(teamDashboardPage.loginConfigRequireMfaCheckbox).toBeChecked({ checked: true });
      await expect(teamDashboardPage.loginConfigAllowIdentityLinkingCheckbox).toBeChecked({ checked: false });
      await expect(teamDashboardPage.loginConfigAuthenticatorAppCheckbox).toBeChecked({ checked: true });
      await expect(teamDashboardPage.loginConfigEmailCheckbox).toBeChecked({ checked: true });
      await expect(teamDashboardPage.loginConfigUsernamePasswordCheckbox).toBeChecked({ checked: true });
      await expect(teamDashboardPage.loginConfigGoogleCheckbox).toBeChecked({ checked: true });
      await expect(teamDashboardPage.loginConfigSalesforceCheckbox).toBeChecked({ checked: true });
    });

    await test.step('Verify Auth Activity', async () => {
      // TODO:
    });

    const initialUserSessionCount = await test.step('Verify current user session count', async () => {
      const { userSessionModal, viewUserSessionsButton } = teamDashboardPage;
      await viewUserSessionsButton.click();
      await expect(userSessionModal.getByRole('heading', { name: 'User Sessions' })).toBeVisible();
      const tableRows = userSessionModal.locator('.slds-table > tbody > tr');
      await expect(tableRows.last()).toBeVisible();
      const count = await tableRows.count();
      await userSessionModal.getByRole('button', { name: 'Close' }).click();
      return count;
    });

    const { member1Page, member2Page, billingMember1Page } =
      await test.step('Ensure members are logged in with existing session', async () => {
        // Make sure member is logged in
        const member1Page = await member1.context.newPage();
        await member1Page.goto('/app/home');
        expect(member1Page.url()).toContain('/app/home');

        const member2Page = await member2.context.newPage();
        await member2Page.goto('/app/home');
        expect(member2Page.url()).toContain('/app/home');
        await member2Page.waitForURL('**/app/home');

        const billingMember1Page = await billingMember1.context.newPage();
        await billingMember1Page.goto('/app/home');
        expect(billingMember1Page.url()).toContain('/app/home');

        return { member1Page, member2Page, billingMember1Page };
      });

    await test.step('Verify standard user cannot access team page', async () => {
      const page = member1Page;
      await page.goto('/app/teams');
      // gets redirected back to home since user is not admin/billing user
      await page.waitForURL('**/app/home');
    });

    await test.step('Verify billing user has limited access', async () => {
      const page = billingMember1Page;
      await page.goto('/app/home');

      await expect(page.getByRole('heading', { name: 'Manage Profile' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Manage Billing' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Manage Team' })).toBeVisible();

      // Scope to content: the header context-bar item is now also a role="link" named "Team Dashboard"
      await page.getByTestId('content').getByRole('link', { name: 'Team Dashboard' }).click();
      await expect(page.getByRole('heading', { name: 'Team Dashboard' })).toBeVisible();

      await expect(teamDashboardPage.viewAuthActivityButton).toBeVisible();
      await expect(teamDashboardPage.viewUserSessionsButton).toBeVisible();
      await expect(teamDashboardPage.addTeamMemberButton).toBeVisible();

      const row = page.getByTestId(`team-member-row-${adminUser.teamMembership.user.email}`);
      await expect(row.getByText(adminUser.teamMembership.user.email, { exact: true })).toBeVisible();
      await expect(row.getByTestId('user-row-actions')).toHaveCount(0); // Actions for admin user are not available

      const row1 = page.getByTestId(`team-member-row-${billingMember1.teamMembership.user.email}`);
      await expect(row1.getByText(billingMember1.teamMembership.user.email, { exact: true })).toBeVisible();
      await expect(row1.getByTestId('user-row-actions')).toHaveCount(0); // Actions for current user are not available

      const row2 = page.getByTestId(`team-member-row-${member1.teamMembership.user.email}`);
      await expect(row2.getByText(member1.teamMembership.user.email, { exact: true })).toBeVisible();
      await expect(row2.getByTestId('user-row-actions')).toBeVisible();

      const row3 = page.getByTestId(`team-member-row-${member2.teamMembership.user.email}`);
      await expect(row3.getByText(member2.teamMembership.user.email, { exact: true })).toBeVisible();
      await expect(row3.getByTestId('user-row-actions')).toBeVisible();
      return page;
    });

    await test.step('Confirm manual session revocation works for billing member', async () => {
      // Make sure member is logged in
      const member = billingMember1;

      const getByPageBannerPromise = expect(page.getByRole('heading', { name: 'Session revoked successfully.' })).toBeVisible();
      await teamDashboardPage.revokeUserSession(member.user.email);
      await getByPageBannerPromise;

      // make sure session gets revoked
      await billingMember1Page.reload();
      // ensure user is logged out since session is expired
      await expect(billingMember1Page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
      await billingMember1Page.close();
    });

    await test.step('Update login configuration', async () => {
      await expect(page.getByText(team.name)).toBeVisible();

      await teamDashboardPage.loginConfigRequireMfaCheckbox.check();
      await teamDashboardPage.loginConfigEmailCheckbox.uncheck();
      await teamDashboardPage.loginConfigAllowIdentityLinkingCheckbox.uncheck();
      await teamDashboardPage.saveLoginConfiguration(teamCreationUtils.adminUser.user.password);

      await page.reload();
      // ensure save persists
      await expect(teamDashboardPage.loginConfigRequireMfaCheckbox).toBeChecked({ checked: true });
      await expect(teamDashboardPage.loginConfigEmailCheckbox).toBeChecked({ checked: false });
      await expect(teamDashboardPage.loginConfigAllowIdentityLinkingCheckbox).toBeChecked({ checked: false });
    });

    await test.step('Verify invalid sessions were removed', async () => {
      const { userSessionModal, viewUserSessionsButton } = teamDashboardPage;
      await viewUserSessionsButton.click();
      await expect(userSessionModal.getByRole('heading', { name: 'User Sessions' })).toBeVisible();
      const tableRows = userSessionModal.locator('.slds-table > tbody > tr');
      await expect(tableRows.last()).toBeVisible();
      // TODO: would be better to have a better check here - to ensure specific sessions are removed
      expect(await tableRows.count()).toBeLessThan(initialUserSessionCount);
      await userSessionModal.getByRole('button', { name: 'Close' }).click();
    });

    await test.step('Ensure user1 was logged out and requires OTP enrollment on next login', async () => {
      const authenticationPage = new AuthenticationPage(member1Page);
      await member1Page.reload();
      expect(member1Page.url()).toContain('/auth/login');

      await authenticationPage.loginAndExpectOtpEnrollment(member1.user.email, member1.user.password);

      await authenticationPage.enrollInOtp(member1.user.email);

      await member1Page.close();
    });

    await test.step('Ensure user2 did not have their session revoked', async () => {
      await member2Page.reload();
      expect(member2Page.url()).toContain('/app');
    });

    await test.step('Set user 2 to inactive', async () => {
      const row = page.getByTestId(`team-member-row-${member2.teamMembership.user.email}`);
      const rowActions = row.getByTestId('user-row-actions');
      await rowActions.click();
      // The row's menu is portaled, so it is not reachable as a descendant of the row — tie the menu back
      // to the row through the trigger instead, since only one row menu can be open at a time.
      await expect(rowActions).toHaveAttribute('aria-expanded', 'true');
      await page.getByRole('menu', { name: 'action' }).getByRole('menuitem', { name: 'Deactivate' }).click();

      const updateModal = page.getByTestId('team-member-status-update-modal');

      await expect(updateModal.getByText('Once deactivated, this user')).toBeVisible();
      await expect(updateModal.getByText(member2.teamMembership.user.name)).toBeVisible();
      await updateModal.getByRole('button', { name: 'Save' }).click();

      await expect(page.getByRole('heading', { name: 'Successfully deactivated' })).toBeVisible();
    });

    await test.step('Ensure user2 was logged out and is prevented from logging back in', async () => {
      // The open page can redirect itself to login as soon as a background request gets a 401 for the revoked
      // session, which aborts an in-flight reload. Either path must end on the login page.
      await member2Page.reload().catch(() => undefined);
      await member2Page.waitForURL(/\/auth\/login/);
      const authenticationPage = new AuthenticationPage(member2Page);
      await authenticationPage.fillOutLoginForm(member2.user.email, member2.user.password);
      expect(member2Page.url()).toContain('/auth/login');
      await expect(member2Page.getByText('Your account is inactive.')).toBeVisible();
      await member2Page.close();
    });
  });

  test('Team invitations', async ({ authenticationPage, teamDashboardPage, teamCreationUtils1User: teamCreationUtils, page, browser }) => {
    const { team } = teamCreationUtils;

    await test.step('Go to team dashboard', async () => {
      await teamDashboardPage.goToTeamDashboardPage();

      expect(page.getByRole('heading', { name: 'Team Dashboard' })).toBeTruthy();
    });

    // Register two new users that will be invited to join the team
    const [{ user: existingUser1, context: existingUser1Context }, { user: existingUser2, context: existingUser2Context }] =
      await test.step('Register in advance of sign up without OTP', async () => {
        return await Promise.all([
          browser.newContext({ storageState: { cookies: [], origins: [] } }).then((context) => {
            return context.newPage().then(async (page) => {
              const user = await new AuthenticationPage(page).signUpAndVerifyEmail();
              teamCreationUtils.users.push(user);

              await page.getByRole('button', { name: 'Avatar' }).click();
              await page.getByRole('menuitem', { name: 'Profile' }).click();
              await page.close();

              return { user, context };
            });
          }),
          browser.newContext({ storageState: { cookies: [], origins: [] } }).then((context) => {
            return context.newPage().then(async (page) => {
              const user = await new AuthenticationPage(page).signUpAndVerifyEmail();
              teamCreationUtils.users.push(user);
              await page.getByRole('button', { name: 'Avatar' }).click();
              await page.getByRole('menuitem', { name: 'Profile' }).click();

              const secret = await enrollInTotp(page, user.password);
              await page.close();

              return { user, context, secret };
            });
          }),
        ]);
      });

    // User can accept an invitation
    // User can sign up and is redirected to invitation team
    // User must be enrolled in MFA and have valid providers (validate error messages)
    // ideally also confirm that server has same validation if using API directly

    const { user1Email, user2Email, teamInvites, users } = await test.step('Invite new team member', async () => {
      const user1Email = authenticationPage.generateTestEmail();
      const user2Email = authenticationPage.generateTestEmail();
      const users = [user1Email, user2Email, existingUser1.email, existingUser2.email];
      teamCreationUtils.userEmails.push(user1Email, user2Email);

      // Verify invites shows up in list
      await teamDashboardPage.inviteTeamMember(user1Email);
      let row = teamDashboardPage.teamInviteTable.getByTestId(`team-member-row-invite-${user1Email}`);
      await expect(row.getByText(user1Email, { exact: true })).toBeVisible();
      await expect(row.getByText('Pending')).toBeVisible();

      await teamDashboardPage.inviteTeamMember(user2Email);
      row = teamDashboardPage.teamInviteTable.getByTestId(`team-member-row-invite-${user2Email}`);
      await expect(row.getByText(user2Email, { exact: true })).toBeVisible();
      await expect(row.getByText('Pending')).toBeVisible();

      await teamDashboardPage.inviteTeamMember(existingUser1.email);
      row = teamDashboardPage.teamInviteTable.getByTestId(`team-member-row-invite-${existingUser1.email}`);
      await expect(row.getByText(existingUser1.email, { exact: true })).toBeVisible();
      await expect(row.getByText('Pending')).toBeVisible();

      await teamDashboardPage.inviteTeamMember(existingUser2.email);
      row = teamDashboardPage.teamInviteTable.getByTestId(`team-member-row-invite-${existingUser2.email}`);
      await expect(row.getByText(existingUser2.email, { exact: true })).toBeVisible();
      await expect(row.getByText('Pending')).toBeVisible();

      // verify email invitations were sent
      const { total: emailCount } = await prisma.orm.public.EmailActivity.where((activity) => activity.email.in(users))
        .where((activity) => activity.subject.like(`%You're Invited to Join a Team on Jetstream%`))
        .aggregate((aggregate) => ({ total: aggregate.count() }));
      expect(emailCount).toBe(users.length);

      const teamInvites = await prisma.orm.public.TeamMemberInvitation.where({ teamId: team.id })
        .where((invitation) => invitation.email.in(users))
        .select('id', 'email', 'role', 'token')
        .all()
        .then((results) => groupByFlat(results, 'email'));

      return { user1Email, user2Email, teamInvites, users };
    });

    const { user: user1, context: user1Context } = await test.step('Accept invite during registration without OTP required', async () => {
      // Verify user is auto-added to team when they sign up via invite link
      return await browser.newContext({ storageState: { cookies: [], origins: [] } }).then((context) => {
        return context.newPage().then(async (page) => {
          const link = getEmailLink({
            baseUrl,
            email: user1Email,
            teamId: teamCreationUtils.team.id,
            token: teamInvites[user1Email].token,
          });

          const user = await new AuthenticationPage(page).signUpAndVerifyEmail(user1Email, link);
          teamCreationUtils.users.push(user);
          await page.getByRole('button', { name: 'Avatar' }).click();
          await page.getByRole('menuitem', { name: 'Profile' }).click();
          await expect(page.getByText(team.name, { exact: true })).toBeVisible();
          await page.close();
          return { user, context, link };
        });
      });
    });

    await test.step('Require OTP MFA for Team Access', async () => {
      await expect(page.getByText(team.name)).toBeVisible();

      await teamDashboardPage.loginConfigRequireMfaCheckbox.check();
      await teamDashboardPage.loginConfigEmailCheckbox.uncheck();
      await teamDashboardPage.loginConfigAllowIdentityLinkingCheckbox.uncheck();
      await teamDashboardPage.saveLoginConfiguration(teamCreationUtils.adminUser.user.password);

      await page.reload();
    });

    await test.step('Accept invite during registration with OTP required', async () => {
      // Verify user is auto-added to team when they sign up via invite link
      return await browser.newContext({ storageState: { cookies: [], origins: [] } }).then((context) => {
        return context.newPage().then(async (page) => {
          const link = getEmailLink({
            baseUrl,
            email: user2Email,
            teamId: teamCreationUtils.team.id,
            token: teamInvites[user2Email].token,
          });

          const user = await new AuthenticationPage(page).signUpAndVerifyEmailAndEnrollInOtp(user2Email, link);
          teamCreationUtils.users.push(user);
          await page.getByRole('button', { name: 'Avatar' }).click();
          await page.getByRole('menuitem', { name: 'Profile' }).click();
          await expect(page.getByText(team.name, { exact: true })).toBeVisible();
          await page.close();
          return { user, context, link };
        });
      });
    });

    await test.step('Ensure existing members without OTP are logged out and forced to enroll in OTP', async () => {
      const page = await user1Context.newPage();
      await page.goto('/app/home');
      expect(page.url()).toContain('/auth/login');

      const authenticationPage = new AuthenticationPage(page);
      await authenticationPage.loginAndExpectOtpEnrollment(user1.email, user1.password);

      await authenticationPage.enrollInOtp(user1.email);
      await page.close();
    });

    await test.step('Accept invite for existing user - not enrolled in OTP', async () => {
      // Verify user is auto-added to team when they sign up via invite link
      const page = await existingUser1Context.newPage();
      const link = getEmailLink({
        baseUrl,
        email: existingUser1.email,
        teamId: teamCreationUtils.team.id,
        token: teamInvites[existingUser1.email].token,
      });
      await page.goto(link);

      await expect(page.getByRole('button', { name: 'Accept Invitation' })).toBeDisabled();
      await expect(page.getByText('Before accepting this')).toBeVisible();

      const page2Promise = page.waitForEvent('popup');
      await page.getByRole('link', { name: 'Update your profile settings' }).click();
      const page2 = await page2Promise;
      await enrollInTotp(page2, existingUser1.password);
      await page2.close();

      await page.reload();
      await expect(page.getByRole('button', { name: 'Accept Invitation' })).toBeEnabled();
      await page.getByRole('button', { name: 'Accept Invitation' }).click();
      // Accepting refreshes the profile and then navigates away; opening Profile before that lands gets overridden
      await page.waitForURL(/\/app\/(home|teams)$/);

      await page.getByRole('button', { name: 'Avatar' }).click();
      await page.getByRole('menuitem', { name: 'Profile' }).click();
      await expect(page.getByText(team.name, { exact: true })).toBeVisible();
      await page.close();
    });

    await test.step('Accept invite for existing user - already enrolled in OTP', async () => {
      // Verify user is auto-added to team when they sign up via invite link
      const page = await existingUser2Context.newPage();
      const link = getEmailLink({
        baseUrl,
        email: existingUser2.email,
        teamId: teamCreationUtils.team.id,
        token: teamInvites[existingUser2.email].token,
      });

      await page.goto(link);
      await expect(page.getByRole('button', { name: 'Accept Invitation' })).toBeEnabled();
      await page.getByRole('button', { name: 'Accept Invitation' }).click();
      // Accepting refreshes the profile and then navigates away; opening Profile before that lands gets overridden
      await page.waitForURL(/\/app\/(home|teams)$/);

      await page.getByRole('button', { name: 'Avatar' }).click();
      await page.getByRole('menuitem', { name: 'Profile' }).click();
      await expect(page.getByText(team.name, { exact: true })).toBeVisible();
      await page.close();
    });

    await test.step('Verify all invited users are now team members', async () => {
      await teamDashboardPage.page.reload();

      for (const email of users) {
        const row = teamDashboardPage.teamMemberTable.getByTestId(`team-member-row-${email}`);
        await expect(row.getByText(email, { exact: true })).toBeVisible();
        await expect(row.getByText('Member')).toBeVisible();
        await expect(row.getByText('Active')).toBeVisible();
        await expect(row.getByText('Authenticator App')).toBeVisible();
        await expect(row.getByText('Username/Password')).toBeVisible();
      }
    });
  });

  test('Stale admin session cannot update invitations after demotion to billing', async ({
    teamCreationUtils3Users: teamCreationUtils,
  }) => {
    const { team } = teamCreationUtils;
    const [, staleAdmin] = teamCreationUtils.members;

    const invitation = await test.step('Create stale admin session with DB billing role', async () => {
      requireRow(await prisma.orm.public.TeamMember.where({ teamId: team.id, userId: staleAdmin.userId }).updateFirst({ role: 'BILLING' }));

      const sessions = await prisma.orm.public.sessions.where({ userId: staleAdmin.userId }).all();
      for (const session of sessions) {
        const sess = session.sess as unknown as SessionData;
        sess.user.teamMembership = { teamId: team.id, role: 'ADMIN', status: 'ACTIVE' };
        requireRow(
          await prisma.orm.public.sessions
            .where({ sid: session.sid })
            .updateFirst({ sess: sess as unknown as Models.public_sessions['sess'] }),
        );
      }

      return prisma.orm.public.TeamMemberInvitation.create({
        teamId: team.id,
        email: `invite-${Date.now()}@playwright.getjetstream.app`,
        role: 'MEMBER',
        expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        lastSentAt: new Date(),
        createdById: teamCreationUtils.adminUser.userId,
        updatedById: teamCreationUtils.adminUser.userId,
      });
    });

    await test.step('Billing role from DB controls resend/update role assignment', async () => {
      // The request has to get past the CSRF check and the identity verification that guards privileged invitations,
      // both of which also answer 403, to reach the role check this test is about
      const { request } = staleAdmin.context;
      const csrfToken = (await staleAdmin.context.cookies()).find(({ name }) => name.endsWith(HTTP.COOKIE.CSRF_SUFFIX))?.value ?? '';
      expect(csrfToken).toBeTruthy();
      const headers = { [HTTP.HEADERS.X_CSRF_TOKEN]: csrfToken };
      const stepUpResponse = await request.post('/api/me/profile/step-up/verify', {
        headers,
        data: { purpose: 'MANAGE_TEAM_MEMBERS', method: 'password', password: staleAdmin.user.password },
      });
      expect(stepUpResponse.ok()).toBeTruthy();
      const { stepUpNonce } = (await stepUpResponse.json()).data;

      const response = await request.put(`/api/teams/${team.id}/invitations/${invitation.id}`, {
        headers,
        data: { role: 'ADMIN', stepUpNonce },
      });

      expect(response.status()).toBe(403);
      const { errorType, message } = await response.json();
      expect(errorType).not.toBe('STEP_UP_AUTH_REQUIRED');
      expect(errorType).not.toBe('CSRF_TOKEN_INVALID');
      expect(message).toMatch(/not allowed/);
      await expect
        .poll(() =>
          prisma.orm.public.TeamMemberInvitation.where({ id: invitation.id })
            .firstOrThrow()
            .then(({ role }) => role),
        )
        .toBe('MEMBER');
    });
  });

  test('OTP MFA enrollment is continued if user abandons process', async ({
    browser,
    page,
    authenticationPage,
    teamDashboardPage,
    teamCreationUtils1User: teamCreationUtils,
  }) => {
    const { team } = teamCreationUtils;

    await test.step('Go to team dashboard and require OTP-only MFA', async () => {
      await teamDashboardPage.goToTeamDashboardPage();
      await teamDashboardPage.loginConfigRequireMfaCheckbox.check();
      await teamDashboardPage.loginConfigEmailCheckbox.uncheck();
      await teamDashboardPage.loginConfigAllowIdentityLinkingCheckbox.uncheck();
      await teamDashboardPage.saveLoginConfiguration(teamCreationUtils.adminUser.user.password);
      await page.reload();
    });

    const { user, context: userContext } = await test.step('Invite user and sign up - pause at OTP enrollment', async () => {
      const userEmail = authenticationPage.generateTestEmail();
      teamCreationUtils.userEmails.push(userEmail);

      await teamDashboardPage.inviteTeamMember(userEmail);

      // Wait for invite row to appear in the table, confirming the record is saved to the DB
      const inviteRow = teamDashboardPage.teamInviteTable.getByTestId(`team-member-row-invite-${userEmail}`);
      await expect(inviteRow.getByText(userEmail, { exact: true })).toBeVisible();
      await expect(inviteRow.getByText('Pending')).toBeVisible();

      const teamInvite = await prisma.orm.public.TeamMemberInvitation.where({ email: userEmail, teamId: team.id })
        .select('token')
        .firstOrThrow();

      const link = getEmailLink({
        baseUrl,
        email: userEmail,
        teamId: team.id,
        token: teamInvite.token,
      });

      const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      const newPage = await context.newPage();
      const user = await new AuthenticationPage(newPage).signUpAndVerifyEmailPauseBeforeEnrollInOtp(userEmail, link);
      teamCreationUtils.users.push(user);

      expect(newPage.url()).toContain('/auth/mfa-enroll');
      const heartbeatResponse = await newPage.request.get('/api/heartbeat', { headers: { Accept: 'application/json' } });
      expect(heartbeatResponse.status()).toBe(401);
      await newPage.close();
      return { user, context };
    });

    await test.step('Navigating to app with abandoned enrollment redirects to enrollment page', async () => {
      const newPage = await userContext.newPage();
      await newPage.goto('/app');
      expect(newPage.url()).toContain('/auth/mfa-enroll/');
      await expect(newPage.getByRole('heading', { name: 'Scan the QR code with your' })).toBeVisible();
      await newPage.close();
    });

    await test.step('Logging in again still redirects to enrollment page', async () => {
      const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      const newPage = await context.newPage();
      const auth = new AuthenticationPage(newPage);
      await auth.loginAndExpectOtpEnrollment(user.email, user.password);
      await newPage.getByRole('link', { name: 'Logout' }).click();
      await context.close();
    });

    await test.step('Completing enrollment grants access to app', async () => {
      const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      const newPage = await context.newPage();
      const auth = new AuthenticationPage(newPage);
      await auth.loginAndExpectOtpEnrollment(user.email, user.password);
      await auth.enrollInOtp(user.email);
      expect(newPage.url()).toContain('/app');
      await context.close();
    });
  });

  test('Allowed providers are enforced', async ({ browser, page, teamDashboardPage, teamCreationUtils3Users: teamCreationUtils }) => {
    const [member1] = teamCreationUtils.members;

    await test.step('Go to team dashboard', async () => {
      await teamDashboardPage.goToTeamDashboardPage();
      expect(page.getByRole('heading', { name: 'Team Dashboard' })).toBeTruthy();
    });

    await test.step('Disable username/password as an allowed login provider', async () => {
      await teamDashboardPage.loginConfigUsernamePasswordCheckbox.uncheck();
      await teamDashboardPage.saveLoginConfiguration(teamCreationUtils.adminUser.user.password);
      await page.reload();
      await expect(teamDashboardPage.loginConfigUsernamePasswordCheckbox).toBeChecked({ checked: false });
    });

    await test.step('Team member cannot log in with credentials after provider is disabled', async () => {
      const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      const memberPage = await context.newPage();
      const memberAuth = new AuthenticationPage(memberPage);
      await memberAuth.fillOutLoginForm(member1.user.email, member1.user.password);

      // The banner must name the methods the team still allows - a user who is only told their
      // method is rejected has no way to discover which one to use instead.
      await expect(
        memberPage.getByText(
          `Email and password sign-in isn't enabled for your team. Sign in with Google or Salesforce, or contact your Jetstream administrator.`,
        ),
      ).toBeVisible();

      await context.close();
    });
  });

  test('Double-CSRF middleware is installed on /api/teams and /api/billing route groups', async ({
    page,
    teamCreationUtils1User: teamCreationUtils,
  }) => {
    // Proves the middleware is WIRED (not just that happy-path clients happen to include the header).
    // Sending an authenticated POST with an obviously-wrong X-Csrf-Token must be rejected with 403 —
    // if the middleware were missing, the wrong header would be ignored and the request would
    // progress to the controller and fail for a different reason (or succeed).
    // teamCreationUtils1User drives the admin through the shared `page` fixture (not a
    // dedicated browser context), so use `page.request` to issue authenticated API calls.
    const { team } = teamCreationUtils;
    const request = page.request;

    await test.step('/api/teams rejects mutating requests with a wrong CSRF token', async () => {
      const response = await request.post(`/api/teams/${team.id}/invitations`, {
        headers: { 'X-Csrf-Token': 'obviously-wrong' },
        data: { email: `csrf-probe-${Date.now()}@playwright.getjetstream.app`, role: 'MEMBER' },
      });
      expect(response.status()).toBe(403);
    });

    await test.step('/api/billing rejects mutating requests with a wrong CSRF token', async () => {
      const response = await request.post(`/api/billing/portal`, {
        headers: { 'X-Csrf-Token': 'obviously-wrong' },
        data: {},
      });
      expect(response.status()).toBe(403);
    });
  });

  test('Team dashboard - Access controls', async ({ authenticationPage, teamCreationUtils3Users: teamCreationUtils }) => {
    const { adminUser, team } = teamCreationUtils;
    const [member1, , billingMember1] = teamCreationUtils.members;

    const request = billingMember1.context.request;
    const page = await billingMember1.context.newPage();
    const teamDashboardPage = new TeamDashboardPage(page);

    await page.goto('/app/home');
    expect(page.url()).toContain('/app/home');

    // The API steps below have to reach the permission check they are named for. Two earlier gates answer 403 as
    // well: the CSRF check (so the header is sent) and the identity verification that guards role changes and
    // privileged invitations (so the billing user verifies first and sends the nonce).
    const csrfToken = (await billingMember1.context.cookies()).find(({ name }) => name.endsWith(HTTP.COOKIE.CSRF_SUFFIX))?.value ?? '';
    expect(csrfToken).toBeTruthy();
    const csrfHeaders = { [HTTP.HEADERS.X_CSRF_TOKEN]: csrfToken };
    const stepUpResponse = await request.post('/api/me/profile/step-up/verify', {
      headers: csrfHeaders,
      data: { purpose: 'MANAGE_TEAM_MEMBERS', method: 'password', password: billingMember1.user.password },
    });
    expect(stepUpResponse.ok()).toBeTruthy();
    const { stepUpNonce } = (await stepUpResponse.json()).data;

    /** A 403 from the role checks themselves, not from the CSRF or identity verification gates in front of them */
    async function expectPermissionDenied(response: APIResponse) {
      expect(response.status()).toBe(403);
      const { errorType, message } = await response.json();
      expect(errorType).not.toBe('STEP_UP_AUTH_REQUIRED');
      expect(errorType).not.toBe('CSRF_TOKEN_INVALID');
      expect(message).toMatch(/not allowed|Forbidden/);
    }

    await test.step('Go to team dashboard', async () => {
      // The top-level navbar entry renders as a plain navigation <a> (role="link"); scope to the header
      // to avoid matching the "Team Dashboard" content link on the home page.
      await page.getByTestId('header').getByRole('link', { name: 'Team Dashboard' }).click();
      expect(page.getByRole('heading', { name: 'Team Dashboard' })).toBeTruthy();
    });

    await test.step('Ensure billing user cannot choose admin role', async () => {
      await teamDashboardPage.addTeamMemberButton.click();
      await expect(teamDashboardPage.teamMemberInviteModal.getByRole('heading', { name: 'Invite Team Member' })).toBeVisible();

      // ensure admin is not an option for the billing user
      await page.getByPlaceholder('Select an Option').click();
      await expect(page.getByRole('option', { name: 'Billing' })).toBeVisible();
      await expect(page.getByRole('option', { name: 'Member' })).toBeVisible();

      // The role picklist renders its list in a portal, outside of the modal
      const options = await page.getByRole('option').all();
      expect(options.length).toBe(2);

      // close menu
      await page.getByPlaceholder('Select an Option').click();

      await teamDashboardPage.teamMemberInviteModal.getByRole('button', { name: 'Cancel' }).click();
    });

    await test.step('Ensure billing user cannot choose admin role', async () => {
      const userEmail = authenticationPage.generateTestEmail();
      const response = await request.post(`/api/teams/${team.id}/invitations`, {
        headers: csrfHeaders,
        data: {
          email: userEmail,
          role: 'ADMIN',
          stepUpNonce,
        },
      });
      await expectPermissionDenied(response);
    });

    await test.step('Ensure billing user cannot change ADMIN role to MEMBER', async () => {
      const response = await request.put(`/api/teams/${team.id}/members/${adminUser.userId}`, {
        headers: csrfHeaders,
        data: { role: 'MEMBER', stepUpNonce },
      });
      await expectPermissionDenied(response);
    });

    await test.step('Ensure billing user cannot change ADMIN role to BILLING', async () => {
      const response = await request.put(`/api/teams/${team.id}/members/${adminUser.userId}`, {
        headers: csrfHeaders,
        data: { role: 'BILLING', stepUpNonce },
      });
      await expectPermissionDenied(response);
    });

    await test.step('Ensure billing user cannot update ADMIN user', async () => {
      const response = await request.put(`/api/teams/${team.id}/members/${adminUser.userId}/status`, {
        headers: csrfHeaders,
        data: {
          status: 'INACTIVE',
          role: 'ADMIN',
          stepUpNonce,
        },
      });
      await expectPermissionDenied(response);
    });

    await test.step('Ensure billing user cannot change MEMBER role to ADMIN', async () => {
      const response = await request.put(`/api/teams/${team.id}/members/${member1.userId}`, {
        headers: csrfHeaders,
        data: { role: 'ADMIN', stepUpNonce },
      });
      await expectPermissionDenied(response);
    });

    await test.step('Ensure billing user cannot change MEMBER role to ADMIN with status change', async () => {
      const response = await request.put(`/api/teams/${team.id}/members/${member1.userId}/status`, {
        headers: csrfHeaders,
        data: {
          status: 'ACTIVE',
          role: 'ADMIN',
          stepUpNonce,
        },
      });
      await expectPermissionDenied(response);
    });

    await test.step('Ensure billing user cannot change MEMBER role to ADMIN while making INACTIVE', async () => {
      const response = await request.put(`/api/teams/${team.id}/members/${member1.userId}/status`, {
        headers: csrfHeaders,
        data: {
          status: 'INACTIVE',
          role: 'ADMIN',
          stepUpNonce,
        },
      });
      await expectPermissionDenied(response);
    });

    await test.step('Ensure billing user cannot modify an ADMIN-scoped invitation', async () => {
      // An ADMIN invitation is created directly; a BILLING caller must not be able to demote
      // its role, "touch" it (resend/extend), or cancel it — regardless of what role is in the body.
      const adminInvitation = await prisma.orm.public.TeamMemberInvitation.create({
        teamId: team.id,
        email: `admin-invite-${Date.now()}@playwright.getjetstream.app`,
        role: 'ADMIN',
        expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        lastSentAt: new Date(),
        createdById: adminUser.userId,
        updatedById: adminUser.userId,
      });

      const demoteResponse = await request.put(`/api/teams/${team.id}/invitations/${adminInvitation.id}`, {
        headers: csrfHeaders,
        data: { role: 'MEMBER', stepUpNonce },
      });
      await expectPermissionDenied(demoteResponse);

      const touchResponse = await request.put(`/api/teams/${team.id}/invitations/${adminInvitation.id}`, {
        headers: csrfHeaders,
        data: {},
      });
      await expectPermissionDenied(touchResponse);

      const cancelResponse = await request.delete(`/api/teams/${team.id}/invitations/${adminInvitation.id}`, { headers: csrfHeaders });
      await expectPermissionDenied(cancelResponse);

      // The invitation must still exist with the original ADMIN role and creator.
      const persisted = await prisma.orm.public.TeamMemberInvitation.where({ id: adminInvitation.id }).firstOrThrow();
      expect(persisted.role).toBe('ADMIN');
      expect(persisted.lastSentAt.getTime()).toBe(adminInvitation.lastSentAt.getTime());
    });
  });
});
