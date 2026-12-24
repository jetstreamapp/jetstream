import { LoginConfigurationWithCallbacks } from '@jetstream/auth/types';
import { updateSsoSettings } from '@jetstream/shared/data';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { atom } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamSSOConfiguration } from '../TeamSSOConfiguration';

vi.mock('@jetstream/shared/data', () => ({
  updateSsoSettings: vi.fn(),
  StepUpCancelledError: class StepUpCancelledError extends Error {},
}));
vi.mock('@jetstream/ui-core', () => ({
  useStepUpAuth: () => ({ runWithStepUp: (action: (options: { stepUpNonce?: string }) => unknown) => action({}) }),
}));
vi.mock('@jetstream/ui/app-state', () => ({
  abilityState: atom({ can: () => true, cannot: () => false }),
}));
vi.mock('../ConfigureSsoModal', () => ({ ConfigureSsoModal: () => null }));

const ssoConfig = {
  ssoProvider: 'SAML',
  ssoEnabled: true,
  ssoJitProvisioningEnabled: false,
  ssoBypassEnabled: true,
  ssoBypassEnabledRoles: ['ADMIN'],
} as unknown as LoginConfigurationWithCallbacks;

describe('TeamSSOConfiguration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(updateSsoSettings).mockResolvedValue(ssoConfig);
  });

  it('keeps the only bypass role after its removal was rejected and another role is added', async () => {
    render(
      <TeamSSOConfiguration
        teamId="team-1"
        ssoConfig={ssoConfig}
        hasVerifiedDomain
        ssoIsOnlyLoginProvider={false}
        onSsoConfigChange={vi.fn()}
        reloadConfig={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox', { name: /^Admin/ }));
    expect(updateSsoSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox', { name: /^Member/ }));

    await waitFor(() => expect(updateSsoSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateSsoSettings).mock.calls[0][1]).toEqual(expect.objectContaining({ ssoBypassEnabledRoles: ['ADMIN', 'MEMBER'] }));
  });
});
