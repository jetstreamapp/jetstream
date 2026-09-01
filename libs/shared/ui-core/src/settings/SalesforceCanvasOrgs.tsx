import { zodResolver } from '@hookform/resolvers/zod';
import {
  createCanvasOrg,
  createTeamCanvasOrg,
  deleteCanvasOrg,
  deleteTeamCanvasOrg,
  getCanvasOrgs,
  getTeamCanvasInstallationKey,
  getTeamCanvasOrgs,
} from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
import {
  CreateSalesforceCanvasOrgRequest,
  CreateSalesforceCanvasOrgRequestSchema,
  SALESFORCE_CANVAS_ORG_LIMIT,
  SalesforceCanvasOrg,
  SalesforceOrgUi,
} from '@jetstream/types';
import {
  Card,
  ConfirmationModalPromise,
  CopyToClipboard,
  fireToast,
  Grid,
  GridCol,
  Icon,
  Input,
  Modal,
  ScopedNotification,
  Spinner,
} from '@jetstream/ui';
import { fromAppState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { OrgsCombobox } from '../orgs/OrgsCombobox';
import { parseMyDomainBase } from '../orgs/salesforce-login-url.utils';
import { useSettingsSearch } from './layout/settings-search';

const CARD_TITLE = 'Salesforce Managed Package Authorized Orgs';
const CARD_DESCRIPTION =
  'Authorize your production org id and My Domain so it can load the Jetstream Managed Package. All sandboxes that share the same My Domain are covered automatically.';

// The docs list every released version with its install links, so nothing here changes when a version is released
const INSTALL_DOCS_URL = 'https://docs.getjetstream.app/managed-package#install-the-package';

/** Whether this card manages the current user's personal orgs or a team's shared orgs. */
export type CanvasOrgScope = { type: 'user' } | { type: 'team'; teamId: string };

interface SalesforceCanvasOrgsProps {
  scope: CanvasOrgScope;
  /** When false, the card is view-only (no authorize/remove actions) — e.g. a non-admin team member. */
  canManage?: boolean;
}

/**
 * Self-contained card for managing the Salesforce orgs authorized to load the Jetstream Canvas app.
 * Rendered on the personal Settings page (user scope) and the Team Dashboard (team scope); the backing
 * data functions are selected from `scope`.
 */
export function SalesforceCanvasOrgs({ scope, canManage = true }: SalesforceCanvasOrgsProps) {
  // Lets the settings page search find this card by its own wording - elsewhere, such as the Team Dashboard, there is no search
  const { highlight } = useSettingsSearch({ text: [CARD_TITLE, CARD_DESCRIPTION, 'Authorize Org'] });
  const teamId = scope.type === 'team' ? scope.teamId : null;
  const [loading, setLoading] = useState(true);
  const [loadingError, setLoadingError] = useState<string | null>(null);
  const [orgs, setOrgs] = useState<SalesforceCanvasOrg[]>([]);
  const [addModalOpen, setAddModalOpen] = useState(false);

  const loadOrgs = useCallback(async () => {
    try {
      setLoading(true);
      setLoadingError(null);
      const results = teamId ? await getTeamCanvasOrgs(teamId) : await getCanvasOrgs();
      setOrgs(results);
    } catch (ex) {
      setLoadingError(getErrorMessage(ex));
    } finally {
      setLoading(false);
    }
  }, [teamId]);

  useEffect(() => {
    loadOrgs();
  }, [loadOrgs]);

  const atLimit = orgs.length >= SALESFORCE_CANVAS_ORG_LIMIT;

  // Errors intentionally propagate to the modal so they render inline — a toast would be hidden behind
  // the modal overlay.
  async function handleAdd(payload: CreateSalesforceCanvasOrgRequest) {
    const created = teamId ? await createTeamCanvasOrg(teamId, payload) : await createCanvasOrg(payload);
    setOrgs((prior) => [...prior, created]);
    setAddModalOpen(false);
    fireToast({ type: 'success', message: 'Org authorized for the Managed Package' });
  }

  async function handleDelete(org: SalesforceCanvasOrg) {
    if (
      await ConfirmationModalPromise({
        header: 'Remove authorized org',
        content: `Remove ${org.orgName || org.organizationId}? This org (and its sandboxes) will no longer be able to use the Managed Package.`,
      })
    ) {
      try {
        if (teamId) {
          await deleteTeamCanvasOrg(teamId, org.id);
        } else {
          await deleteCanvasOrg(org.id);
        }
        setOrgs((prior) => prior.filter((item) => item.id !== org.id));
        fireToast({ type: 'success', message: 'Org removed' });
      } catch (ex) {
        fireToast({ type: 'error', message: getErrorMessage(ex) });
      }
    }
  }

  return (
    <Card
      title={<span className="slds-truncate">{highlight(CARD_TITLE)}</span>}
      className="slds-m-bottom_medium slds-card_boundary"
      icon={{ type: 'standard', icon: 'connected_apps' }}
      actions={
        canManage ? (
          <button
            className="slds-button slds-button_neutral"
            type="button"
            disabled={atLimit}
            title={atLimit ? 'Only one org can be authorized. Remove it first, or contact support if you need more.' : undefined}
            onClick={() => setAddModalOpen(true)}
          >
            Authorize Org
          </button>
        ) : undefined
      }
    >
      {loading && <Spinner />}
      {loadingError && (
        <ScopedNotification theme="error" className="slds-m-vertical_small">
          {loadingError}
        </ScopedNotification>
      )}
      {!loading && !loadingError && (
        <>
          <p className="slds-text-color_weak slds-m-bottom_small">{highlight(CARD_DESCRIPTION)}</p>
          {orgs.length === 0 ? (
            <p className="slds-text-color_weak">No orgs are authorized yet.</p>
          ) : (
            <ul className="slds-list">
              {orgs.map((org, index) => (
                <li key={org.id} className={index > 0 ? 'slds-p-top_x-small' : undefined}>
                  <Grid verticalAlign="center">
                    <GridCol className="slds-col">
                      <div>
                        <strong>{org.orgName || org.organizationId}</strong>
                      </div>
                      <div className="slds-text-body_small slds-text-color_weak">
                        {org.organizationId}
                        {org.myDomainBase ? ` · ${org.myDomainBase}.my.salesforce.com` : ''}
                      </div>
                    </GridCol>
                    {canManage && (
                      <GridCol bump="left">
                        <button
                          className="slds-button slds-button_icon slds-button_icon-border-filled"
                          type="button"
                          title="Remove"
                          onClick={() => handleDelete(org)}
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
          {canManage && orgs.length > 0 && <InstallPackage teamId={teamId} />}
        </>
      )}

      {addModalOpen && <AddCanvasOrgModal onClose={() => setAddModalOpen(false)} onSave={handleAdd} />}
    </Card>
  );
}

/** Install steps for an authorized org. The key is only requested on demand because every view is written to the team audit log. */
function InstallPackage({ teamId }: { teamId: string | null }) {
  const [loading, setLoading] = useState(false);
  // undefined = not requested yet, null = the server has no key configured
  const [installationKey, setInstallationKey] = useState<string | null | undefined>(undefined);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const keyUnavailable = !teamId || installationKey === null;

  async function handleShowKey() {
    if (!teamId) {
      return;
    }
    try {
      setLoading(true);
      setErrorMessage(null);
      const results = await getTeamCanvasInstallationKey(teamId);
      setInstallationKey(results.installationKey);
    } catch (ex) {
      setErrorMessage(getErrorMessage(ex));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="slds-m-top_medium">
      <h3 className="slds-text-heading_small slds-m-bottom_xx-small">Install the package</h3>
      <p className="slds-text-color_weak slds-m-bottom_x-small">Salesforce asks for an installation key when you install the package.</p>
      {errorMessage && (
        <ScopedNotification theme="error" className="slds-m-bottom_x-small">
          {errorMessage}
        </ScopedNotification>
      )}
      {installationKey && (
        <p className="slds-m-bottom_x-small">
          Installation key: <code>{installationKey}</code>
          <CopyToClipboard
            className="slds-m-left_x-small"
            icon={{ type: 'utility', icon: 'copy', description: 'Copy installation key' }}
            content={installationKey}
          />
        </p>
      )}
      {keyUnavailable && (
        <p className="slds-m-bottom_x-small">
          Contact <a href="mailto:support@getjetstream.app">support@getjetstream.app</a> to get your installation key.
        </p>
      )}
      {!installationKey && !keyUnavailable && (
        <button className="slds-button slds-button_neutral" type="button" disabled={loading} onClick={handleShowKey}>
          Show Installation Key
        </button>
      )}
      <a className="slds-button slds-button_neutral" href={INSTALL_DOCS_URL} target="_blank" rel="noopener noreferrer">
        Installation Instructions
        <Icon type="utility" icon="new_window" className="slds-button__icon slds-button__icon_right" omitContainer />
      </a>
    </div>
  );
}

function AddCanvasOrgModal({
  onClose,
  onSave,
}: {
  onClose: () => void;
  onSave: (payload: CreateSalesforceCanvasOrgRequest) => Promise<void>;
}) {
  const connectedOrgs = useAtomValue(fromAppState.salesforceOrgsState);
  const [saveError, setSaveError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm({
    resolver: zodResolver(CreateSalesforceCanvasOrgRequestSchema),
    defaultValues: { organizationId: '', myDomainBase: '', orgName: '' },
  });

  async function handleSave(values: CreateSalesforceCanvasOrgRequest) {
    setSaveError(null);
    try {
      await onSave(values);
    } catch (ex) {
      setSaveError(getErrorMessage(ex));
    }
  }

  /** Lets users paste a full Salesforce url into the My Domain field and keeps just the domain name */
  function normalizeMyDomainField(value: string) {
    const myDomainBase = parseMyDomainBase(value);
    if (myDomainBase && myDomainBase !== value) {
      setValue('myDomainBase', myDomainBase, { shouldValidate: true, shouldDirty: true });
    }
  }

  const [prefillOrg, setPrefillOrg] = useState<SalesforceOrgUi | null>(null);

  function handlePrefillFromOrg(selectedOrg: SalesforceOrgUi) {
    setPrefillOrg(selectedOrg);
    setValue('organizationId', selectedOrg.organizationId, { shouldValidate: true, shouldDirty: true });
    setValue('myDomainBase', parseMyDomainBase(selectedOrg.instanceUrl) ?? '', { shouldValidate: true, shouldDirty: true });
    setValue('orgName', selectedOrg.orgName || selectedOrg.label, { shouldValidate: true, shouldDirty: true });
  }

  return (
    <Modal
      header="Authorize an Org"
      onClose={onClose}
      footer={
        <>
          <button className="slds-button slds-button_neutral" type="button" onClick={onClose}>
            Cancel
          </button>
          <button form="canvas-org-form" className="slds-button slds-button_brand" type="submit" disabled={isSubmitting}>
            Authorize
          </button>
        </>
      }
    >
      <form id="canvas-org-form" onSubmit={handleSubmit(handleSave)}>
        {saveError && (
          <ScopedNotification theme="error" className="slds-m-bottom_small">
            {saveError}
          </ScopedNotification>
        )}
        {connectedOrgs.length > 0 && (
          <>
            <OrgsCombobox
              containerClassName="slds-m-bottom_x-small"
              label="Prefill from a connected org"
              hideLabel={false}
              placeholder="Select a connected org"
              helpText="Optional: fills in the fields below from an org you've already connected. You can still edit them."
              orgs={connectedOrgs}
              selectedOrg={prefillOrg}
              onSelected={handlePrefillFromOrg}
            />
            <p className="slds-m-bottom_small slds-text-color_weak slds-text-body_small">Or enter the details manually.</p>
          </>
        )}
        {/* ids associate each <label> with its input; without them the required fields had no accessible name */}
        <Input
          id="canvas-org-organization-id"
          label="Production Organization Id"
          labelHelp="Your production org's 15 or 18 character id, starting with 00D. Find it in Setup > Company Information."
          errorMessage={errors.organizationId?.message}
          hasError={!!errors.organizationId}
          isRequired
        >
          <input
            id="canvas-org-organization-id"
            className="slds-input"
            type="text"
            {...register('organizationId')}
            placeholder="00Dxxxxxxxxxxxxxxx"
          />
        </Input>
        <Input
          id="canvas-org-my-domain"
          className="slds-m-top_small"
          label="My Domain"
          labelHelp="Paste your Salesforce url or just the name (for example, acme for acme.my.salesforce.com). All sandboxes that share this My Domain can use the Managed Package."
          errorMessage={errors.myDomainBase?.message}
          hasError={!!errors.myDomainBase}
          isRequired
        >
          <input
            id="canvas-org-my-domain"
            className="slds-input"
            type="text"
            {...register('myDomainBase', { onBlur: (event) => normalizeMyDomainField(event.target.value) })}
            onPaste={(event) => {
              const pastedMyDomainBase = parseMyDomainBase(event.clipboardData.getData('text'));
              if (pastedMyDomainBase) {
                event.preventDefault();
                setValue('myDomainBase', pastedMyDomainBase, { shouldValidate: true, shouldDirty: true });
              }
            }}
            placeholder="acme or https://acme.my.salesforce.com"
          />
        </Input>
        <Input
          id="canvas-org-name"
          className="slds-m-top_small"
          label="Label (optional)"
          errorMessage={errors.orgName?.message}
          hasError={!!errors.orgName}
        >
          <input id="canvas-org-name" className="slds-input" type="text" {...register('orgName')} placeholder="Acme Production" />
        </Input>
      </form>
    </Modal>
  );
}
