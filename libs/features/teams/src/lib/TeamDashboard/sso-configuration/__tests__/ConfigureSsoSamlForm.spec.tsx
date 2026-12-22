import { parseSamlMetadata } from '@jetstream/shared/data';
import { fireToast } from '@jetstream/ui';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigureSsoSamlForm, ConfigureSsoSamlFormProps } from '../ConfigureSsoSamlForm';

vi.mock('@jetstream/shared/data', () => ({ parseSamlMetadata: vi.fn() }));
vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
  fireToast: vi.fn(),
}));

const existingSsoConfig = {
  samlConfiguration: {
    name: 'Okta',
    nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    idpEntityId: 'https://idp.example.com/old',
    idpSsoUrl: 'https://idp.example.com/old/sso',
    idpCertificate: 'OLD-CERT',
    attributeMapping: { email: 'email', userName: 'email', firstName: 'firstName', lastName: 'lastName' },
  },
} as unknown as ConfigureSsoSamlFormProps['existingSsoConfig'];

function setup() {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<ConfigureSsoSamlForm teamId="team-1" existingSsoConfig={existingSsoConfig} onSave={onSave} />);
  fireEvent.click(screen.getByRole('button', { name: 'Paste XML' }));
  const xmlInput = screen.getByLabelText('IdP Metadata XML') as HTMLTextAreaElement;
  fireEvent.change(xmlInput, { target: { value: '<EntityDescriptor/>' } });
  return { onSave, xmlInput };
}

function submit() {
  fireEvent.submit(document.getElementById('sso-form') as HTMLFormElement);
}

describe('ConfigureSsoSamlForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(parseSamlMetadata).mockResolvedValue({
      entityId: 'https://idp.example.com/new',
      ssoUrl: 'https://idp.example.com/new/sso',
      certificate: 'XML-CERT',
    } as Awaited<ReturnType<typeof parseSamlMetadata>>);
  });

  it('saves a field edited after auto-filling from pasted XML, without resubmitting the XML', async () => {
    const { onSave, xmlInput } = setup();

    fireEvent.click(screen.getByRole('button', { name: 'Auto-Fill from XML' }));
    await waitFor(() => expect(xmlInput.value).toBe(''));
    fireEvent.change(document.getElementById('sso-saml-idpCertificate') as HTMLElement, { target: { value: 'CORRECTED-CERT' } });
    submit();

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ idpEntityId: 'https://idp.example.com/new', idpCertificate: 'CORRECTED-CERT', idpMetadataXml: '' }),
    );
  });

  it('asks the user to apply or clear pasted XML instead of saving values that are not on screen', async () => {
    const { onSave } = setup();

    submit();

    await waitFor(() => expect(fireToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(onSave).not.toHaveBeenCalled();
  });
});
