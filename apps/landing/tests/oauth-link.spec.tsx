import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OauthLinkPage from '../pages/oauth-link';

vi.mock('../components/layouts/Layout', () => ({ default: ({ children }) => <div>{children}</div> }));

const CLIENT_URL = 'https://getjetstream.app';

describe('oauth-link page', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it.each(['Acme 100% Sandbox', 'Acme %20 Sandbox', 'Acme + Söhne'])(
    'sends org data containing "%s" to the app unchanged',
    async (orgName) => {
      const postMessage = vi.fn();
      vi.stubGlobal('opener', { postMessage });
      vi.spyOn(window, 'close').mockImplementation(() => undefined);
      const data = JSON.stringify({ orgName });
      // Encoded the way the API builds the redirect
      const query = new URLSearchParams({ type: 'salesforce', clientUrl: CLIENT_URL, data }).toString().replaceAll('+', '%20');
      window.history.replaceState(null, '', `/oauth-link/?${query}`);

      render(<OauthLinkPage />);

      await waitFor(() => expect(postMessage).toHaveBeenCalledExactlyOnceWith(data, CLIENT_URL));
    },
  );
});
