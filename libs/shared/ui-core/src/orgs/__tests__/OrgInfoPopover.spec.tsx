import { axeScan } from '@jetstream/test-utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { atom } from 'jotai';
import { describe, expect, it, vi } from 'vitest';

// `@jetstream/ui/app-state` fetches app info at module load and `..` is the full ui-core barrel;
// neither is needed for the focus behaviour under test. `doMock` + dynamic import as in AddOrg.spec.
vi.doMock('@jetstream/ui/app-state', () => ({
  applicationCookieState: atom({ serverUrl: 'https://test.getjetstream.app' }),
  selectSkipFrontdoorAuth: atom(false),
}));

vi.doMock('../..', () => ({}));

// Held outside the factory so the spec can assert on it: a dynamic import of the library from
// the spec would make the nx boundary rule treat every static import of it in ui-core as an error
const clearCacheForOrg = vi.fn();
vi.doMock('@jetstream/shared/data', () => ({
  clearCacheForOrg,
}));

const { OrgInfoPopover } = await import('../OrgInfoPopover');

const org = {
  uniqueId: '00D000000000001-005000000000001',
  label: 'Acme',
  username: 'john.smith@acme.com',
  orgName: 'ACME Corporation',
  organizationId: '00D000000000001',
  instanceUrl: 'https://acme.my.salesforce.com',
  userId: '005000000000001',
  email: 'john.smith@acme.com',
} as SalesforceOrgUi;

function renderOpen() {
  const onRemoveOrg = vi.fn();
  const result = render(<OrgInfoPopover org={org} onRemoveOrg={onRemoveOrg} />);
  fireEvent.click(screen.getByRole('button', { name: 'Salesforce org details' }));
  return { ...result, onRemoveOrg };
}

describe('OrgInfoPopover', () => {
  describe('remove org confirmation', () => {
    // The button that was activated unmounts as the confirmation mounts, so without explicit
    // handling focus falls to <body> both on the way in and on the way back out
    it('moves focus to "Keep Org" when the confirmation opens and back to "Remove Org" when it is dismissed', async () => {
      renderOpen();
      const removeOrgButton = screen.getByRole('button', { name: 'Remove Org' });
      removeOrgButton.focus();
      fireEvent.click(removeOrgButton);

      const keepOrgButton = screen.getByRole('button', { name: 'Keep Org' });
      await waitFor(() => expect(document.activeElement).toBe(keepOrgButton));

      fireEvent.click(keepOrgButton);
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove Org' })));
    });

    it('describes both confirmation buttons with the warning text, since focus lands on them directly', () => {
      renderOpen();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Org' }));

      for (const buttonName of ['Keep Org', 'Remove Org']) {
        const describedById = screen.getByRole('button', { name: buttonName }).getAttribute('aria-describedby') as string;
        expect(document.getElementById(describedById)?.textContent).toMatch(/remove this org from jetstream/i);
      }
    });

    it('removes the org from the confirmation and passes the axe scan while it is open', async () => {
      const { baseElement, onRemoveOrg } = renderOpen();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Org' }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove Org' }));

      expect(onRemoveOrg).toHaveBeenCalledWith(org);
      await axeScan(baseElement);
    });
  });

  describe('reconnect org', () => {
    it.each([
      ['its My Domain', 'https://acme.my.salesforce.com', false, 'https://acme.my.salesforce.com'],
      ['the sandbox login when it has no My Domain', 'https://cs123.salesforce.com', true, 'https://test.salesforce.com'],
    ])('uses the provided handler with %s', (_description, instanceUrl, orgIsSandbox, loginUrl) => {
      const onAddOrg = vi.fn();
      const onAddOrgHandlerFn = vi.fn();
      const expiredOrg = { ...org, instanceUrl, orgIsSandbox, connectionError: 'expired' };
      render(<OrgInfoPopover org={expiredOrg} onAddOrg={onAddOrg} onAddOrgHandlerFn={onAddOrgHandlerFn} />);
      fireEvent.click(screen.getByRole('button', { name: 'Salesforce org details' }));

      fireEvent.click(screen.getByRole('button', { name: 'Reconnect Org' }));

      expect(onAddOrgHandlerFn).toHaveBeenCalledExactlyOnceWith(
        { serverUrl: 'https://test.getjetstream.app', loginUrl, loginHint: 'john.smith@acme.com' },
        expect.any(Function),
      );
      const reconnectedOrg = { ...expiredOrg, connectionError: null };
      onAddOrgHandlerFn.mock.lastCall?.[1](reconnectedOrg);
      expect(onAddOrg).toHaveBeenCalledWith(reconnectedOrg, true);
    });
  });

  describe('when another org is selected', () => {
    const otherOrg = { ...org, uniqueId: '00D000000000002-005000000000002', username: 'jane@other.com' } as SalesforceOrgUi;

    it('asks for confirmation again before removing it', async () => {
      const { rerender, onRemoveOrg } = renderOpen();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Org' }));
      expect(screen.getByRole('button', { name: 'Keep Org' })).toBeTruthy();

      rerender(<OrgInfoPopover org={otherOrg} onRemoveOrg={onRemoveOrg} />);

      await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep Org' })).toBeNull());
      expect(onRemoveOrg).not.toHaveBeenCalled();
    });

    it('allows its cache to be cleared', async () => {
      clearCacheForOrg.mockClear();
      const { rerender, onRemoveOrg } = renderOpen();
      fireEvent.click(screen.getByRole('button', { name: 'Clear Cached Data' }));

      rerender(<OrgInfoPopover org={otherOrg} onRemoveOrg={onRemoveOrg} />);
      fireEvent.click(screen.getByRole('button', { name: 'Clear Cached Data' }));

      expect(clearCacheForOrg).toHaveBeenLastCalledWith(otherOrg);
    });
  });

  describe('clear cached data', () => {
    // The button disables itself on click; the native attribute would drop focus to <body>
    it('keeps focus on the button once it disables itself and announces the result', async () => {
      clearCacheForOrg.mockClear();
      const { baseElement } = renderOpen();
      const button = screen.getByRole('button', { name: 'Clear Cached Data' });
      button.focus();
      fireEvent.click(button);

      expect(clearCacheForOrg).toHaveBeenCalledWith(org);
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(document.activeElement).toBe(button);
      // useAnnouncer clear-then-sets on a 100ms timer, which can overrun waitFor's 1s default under a
      // fully parallel test run
      await waitFor(() => expect(screen.getByText('Cached data cleared')).toBeTruthy(), { timeout: 5000 });

      // aria-disabled is not enforced by the browser, so the guarded click must not clear twice
      fireEvent.click(button);
      expect(clearCacheForOrg).toHaveBeenCalledTimes(1);

      const results = await axeScan(baseElement);
      expect(results.violations).toEqual([]);
    });
  });
});
