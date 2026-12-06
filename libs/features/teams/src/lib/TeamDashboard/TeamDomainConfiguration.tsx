import { zodResolver } from '@hookform/resolvers/zod';
import { BLOCKED_PUBLIC_EMAIL_DOMAINS } from '@jetstream/shared/constants';
import { deleteDomainVerification, saveDomainVerification, StepUpCancelledError, verifyDomain } from '@jetstream/shared/data';
import { saveFile } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DomainVerification, isDomainVerificationExpired } from '@jetstream/types';
import {
  Badge,
  Card,
  ConfirmationModalPromise,
  FeedbackLink,
  fireToast,
  Grid,
  GridCol,
  Icon,
  Input,
  Modal,
  Spinner,
  Tooltip,
} from '@jetstream/ui';
import { useStepUpAuth } from '@jetstream/ui-core';
import { abilityState } from '@jetstream/ui/app-state';
import { parseISO } from 'date-fns/parseISO';
import { useAtomValue } from 'jotai';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import z from 'zod';
import { TEAM_DOMAIN_STEP_UP } from './team-step-up-prompts';

interface TeamDomainConfigurationProps {
  teamId: string;
  domains: DomainVerification[];
  hasSsoEnabled: boolean;
  onChange: (action: 'ADD' | 'VERIFY' | 'DELETE', domain: DomainVerification) => void;
}

export function TeamDomainConfiguration({ teamId, domains, hasSsoEnabled, onChange }: TeamDomainConfigurationProps) {
  const [addDomainModalOpen, setAddDomainModalOpen] = useState(false);
  const [verifyModalOpen, setVerifyModalOpen] = useState<DomainVerification | null>(null);
  const ability = useAtomValue(abilityState);

  const pendingDomains = domains.filter(({ status }) => status === 'PENDING');
  const verifiedDomains = domains.filter(({ status }) => status === 'VERIFIED');
  const verifiedDomainCount = verifiedDomains.length;

  const canUpdate = ability.can('update', 'DomainConfiguration');
  const canDelete = ability.can('delete', 'DomainConfiguration');
  const { runWithStepUp } = useStepUpAuth();

  async function handleAddDomain(domain: string) {
    try {
      const savedVerification = await runWithStepUp(
        ({ stepUpNonce }) => saveDomainVerification(teamId, domain, stepUpNonce),
        TEAM_DOMAIN_STEP_UP,
      );
      setAddDomainModalOpen(false);
      // Re-adding a domain that is already verified returns it unchanged, so there is nothing left to verify
      if (savedVerification.status === 'VERIFIED') {
        onChange('VERIFY', savedVerification);
        fireToast({ type: 'info', message: 'This domain is already verified' });
        return;
      }
      setVerifyModalOpen(savedVerification);
      onChange('ADD', savedVerification);
      fireToast({ type: 'success', message: 'Domain verification request created' });
    } catch (ex) {
      // Dismissing the identity prompt is not a failure: the add-domain form stays open
      if (ex instanceof StepUpCancelledError) {
        return;
      }
      fireToast({ type: 'error', message: getErrorMessage(ex) });
    }
  }

  /**
   * Deleting removes the row holding the focused delete button, which would drop keyboard focus to
   * <body> — land on the neighbouring domain's last control, or the Add Domain button when none is left.
   */
  async function handleDelete(domain: DomainVerification, triggerElement?: HTMLElement) {
    const row = triggerElement?.closest('li');
    const adjacentRow = (row?.previousElementSibling ?? row?.nextElementSibling) as HTMLElement | null;
    if (
      await ConfirmationModalPromise({
        content: 'Are you sure you want to delete this domain?',
      })
    ) {
      try {
        await runWithStepUp(({ stepUpNonce }) => deleteDomainVerification(teamId, domain.id, stepUpNonce), TEAM_DOMAIN_STEP_UP);
        // loadVerifications();
        fireToast({ type: 'success', message: 'Domain deleted successfully' });
        onChange('DELETE', domain);
        window.setTimeout(() => {
          if (adjacentRow?.isConnected) {
            const controls = adjacentRow.querySelectorAll<HTMLElement>('button, a[href], input, [tabindex]');
            if (controls.length) {
              controls[controls.length - 1].focus();
              return;
            }
          }
          document.getElementById(ADD_DOMAIN_BUTTON_ID)?.focus();
        });
      } catch (ex) {
        if (ex instanceof StepUpCancelledError) {
          return;
        }
        fireToast({ type: 'error', message: getErrorMessage(ex) });
      }
    }
  }

  async function handleVerify(domain: DomainVerification) {
    setVerifyModalOpen(null);
    onChange('VERIFY', domain);
  }

  return (
    <Card
      title="Domain Management"
      className="slds-m-bottom_medium slds-card_boundary"
      icon={{ type: 'standard', icon: 'people' }}
      actions={
        canUpdate ? (
          <button
            id={ADD_DOMAIN_BUTTON_ID}
            className="slds-button slds-button_neutral"
            type="button"
            onClick={() => setAddDomainModalOpen(true)}
          >
            Add Domain
          </button>
        ) : undefined
      }
    >
      <div className="">
        {verifiedDomains.length === 0 ? (
          <p className="slds-text-color_weak">
            You don't have any verified domains. Setting up a verified domain is required to enable Single-Sign On.
          </p>
        ) : (
          <ul className="slds-list">
            {verifiedDomains.map((domain, index) => (
              <li key={domain.id} className={index > 0 ? 'slds-p-top_x-small' : undefined}>
                <Grid verticalAlign="center">
                  <Grid verticalAlign="center">
                    <Badge type="success" className="slds-m-right_small">
                      Verified
                    </Badge>
                    <strong>{domain.domain}</strong>
                  </Grid>
                  {canDelete && (!hasSsoEnabled || verifiedDomainCount > 1) && (
                    <GridCol bump="left">
                      <button
                        className="slds-button slds-button_icon slds-button_icon-border-filled"
                        type="button"
                        aria-label={`Delete domain ${domain.domain}`}
                        onClick={(event) => handleDelete(domain, event.currentTarget)}
                      >
                        <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
                      </button>
                    </GridCol>
                  )}
                </Grid>
              </li>
            ))}
          </ul>
        )}

        {pendingDomains.length > 0 && (
          <ul className="slds-list">
            {pendingDomains.map((domain, index) => {
              const isExpired = isDomainVerificationExpired(domain);
              const expiresAt = parseISO(domain.expiresAt);
              return (
                <li key={domain.id} className={index > 0 ? 'slds-p-top_x-small' : undefined}>
                  <Grid verticalAlign="center">
                    <GridCol className="slds-col">
                      <Grid verticalAlign="center">
                        {isExpired ? (
                          <Tooltip
                            content={`This verification request expired on ${expiresAt.toLocaleString()}. Delete it and add the domain again to receive a new verification code.`}
                          >
                            <Badge type="warning" className="slds-m-right_small">
                              Expired
                            </Badge>
                          </Tooltip>
                        ) : (
                          <Tooltip content={`Verify this domain before ${expiresAt.toLocaleString()} or the request will expire.`}>
                            <Badge type="default" className="slds-m-right_small">
                              Pending Verification
                            </Badge>
                          </Tooltip>
                        )}
                        <strong>{domain.domain}</strong>
                      </Grid>
                    </GridCol>
                    {canUpdate && (
                      <GridCol bump="left">
                        {!isExpired && (
                          <button
                            className="slds-button slds-button_neutral slds-m-right_x-small"
                            type="button"
                            aria-label={`Verify ${domain.domain}`}
                            onClick={() => setVerifyModalOpen(domain)}
                          >
                            Verify
                          </button>
                        )}
                        <button
                          className="slds-button slds-button_icon slds-button_icon-border-filled"
                          type="button"
                          aria-label={`Delete domain ${domain.domain}`}
                          onClick={(event) => handleDelete(domain, event.currentTarget)}
                        >
                          <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
                        </button>
                      </GridCol>
                    )}
                  </Grid>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {addDomainModalOpen && <AddDomainModal onClose={() => setAddDomainModalOpen(false)} onSave={handleAddDomain} />}

      {verifyModalOpen && (
        <VerifyDomainModal
          teamId={teamId}
          verification={verifyModalOpen}
          onClose={(verified) => (verified ? handleVerify(verifyModalOpen) : setVerifyModalOpen(null))}
        />
      )}
    </Card>
  );
}

/** Focus target after the last domain row is deleted (its own delete button unmounts with it) */
const ADD_DOMAIN_BUTTON_ID = 'team-domain-add-domain';

const FormSchema = z.object({
  domain: z
    .string()
    .toLowerCase()
    .min(1)
    .max(255)
    .regex(z.regexes.domain, { error: 'Invalid domain format' })
    .refine((domain) => !BLOCKED_PUBLIC_EMAIL_DOMAINS.has(domain), {
      message: 'Public email provider domains cannot be claimed for SSO verification',
    }),
});

function AddDomainModal({ onClose, onSave }: { onClose: () => void; onSave: (domain: string) => void }) {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(FormSchema),
    defaultValues: { domain: '' },
  });

  return (
    <Modal
      header="Add Domain"
      onClose={onClose}
      footer={
        <>
          <button className="slds-button slds-button_neutral" type="button" onClick={onClose}>
            Cancel
          </button>
          <button form="domain-form" className="slds-button slds-button_brand" type="submit">
            Continue
          </button>
        </>
      }
    >
      <form id="domain-form" onSubmit={handleSubmit(({ domain }) => onSave(domain))}>
        <Input
          id="domain"
          label="Domain"
          errorMessage={errors.domain?.message}
          hasError={!!errors.domain}
          errorMessageId="domain-error"
          isRequired
        >
          <input id="domain" className="slds-input" type="text" {...register('domain')} placeholder="example.com" />
        </Input>
        <div className="slds-m-top_small">
          <p>To verify ownership of your domain, you will need to add a DNS TXT record or have a publicly accessible file on the domain.</p>
          <p>Specific instructions will be provided in the next step.</p>
        </div>
      </form>
    </Modal>
  );
}

function VerifyDomainModal({
  teamId,
  verification,
  onClose,
}: {
  teamId: string;
  verification: DomainVerification;
  onClose: (verified?: boolean) => void;
}) {
  const [loading, setIsLoading] = useState(false);
  const [verificationMessage, setVerificationMessage] = useState<string>();
  const { runWithStepUp } = useStepUpAuth();

  async function handleVerify() {
    try {
      setIsLoading(true);
      const result = await runWithStepUp(({ stepUpNonce }) => verifyDomain(teamId, verification.id, stepUpNonce), TEAM_DOMAIN_STEP_UP);
      if (result.success && result.verification) {
        fireToast({ type: 'success', message: 'Domain verified successfully' });
        onClose(true);
      } else {
        setVerificationMessage(result.message || 'Verification failed');
      }
    } catch (ex) {
      if (ex instanceof StepUpCancelledError) {
        return;
      }
      setVerificationMessage(getErrorMessage(ex));
    } finally {
      setIsLoading(false);
    }
  }

  function downloadTxtFile() {
    saveFile(`${verification.verificationCode}`, 'jetstream-verification', 'text/plain;charset=utf-8');
  }

  return (
    <Modal
      header={`Verify ${verification.domain}`}
      onClose={onClose}
      footer={
        <Grid align="spread" verticalAlign="center">
          <FeedbackLink
            label="Need Help?"
            type="EMAIL"
            omitInNewWindowIcon
            emailLinkParams={{ subject: `Help with domain verification: ${verification.domain}` }}
          />
          <div>
            <button key="cancel" className="slds-button slds-button_neutral" type="button" onClick={() => onClose()}>
              Cancel
            </button>
            <button key="verify" className="slds-button slds-button_brand slds-is-relative" type="button" onClick={handleVerify}>
              {loading && <Spinner size="x-small" />}
              Check Verification
            </button>
          </div>
        </Grid>
      }
    >
      <p>
        To verify ownership of <strong>{verification.domain}</strong>, add a DNS{' '}
        <strong>
          <code>TXT</code>
        </strong>{' '}
        record to your domain with the following value:
      </p>
      <code className="slds-box slds-theme_shade slds-m-vertical_small slds-show">{verification.verificationCode}</code>
      <p>
        Add this{' '}
        <strong>
          <code>TXT</code>
        </strong>{' '}
        record either on the root domain{' '}
        <strong>
          <code>{verification.domain}</code>
        </strong>{' '}
        or on the subdomain{' '}
        <strong>
          <code>_jetstream.{verification.domain}</code>
        </strong>
        .
      </p>
      <p className="slds-m-top_x-small">
        DNS records may take some time to propagate, you may need to wait before verification is successful.
      </p>
      <hr />
      <p>Alternatively, you can host a file containing the code at the following URL:</p>
      <code className="slds-box slds-theme_shade slds-m-vertical_small slds-show">
        https://{verification.domain}/.well-known/jetstream-verification.txt
      </code>
      <button className="slds-button" type="button" onClick={downloadTxtFile}>
        Download Verification File
      </button>
      <p className="slds-m-top_x-small slds-text-color_weak">
        The file must be served from this exact address. Redirects are not followed, so if your domain redirects to <code>www.</code>, use
        the DNS record instead.
      </p>
      {verificationMessage && (
        <p className="slds-text-color_error slds-m-top_small" role="alert">
          {verificationMessage}
        </p>
      )}
    </Modal>
  );
}
