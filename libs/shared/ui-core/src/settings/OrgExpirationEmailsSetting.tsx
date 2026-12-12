import { ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import { SettingsToggleRow } from './layout/SettingsSection';

export interface OrgExpirationEmailsSettingProps {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}

export const OrgExpirationEmailsSetting = ({ enabled, onChange }: OrgExpirationEmailsSettingProps) => {
  return (
    <SettingsToggleRow
      id="setting-org-expiration-emails"
      title="Email me before Salesforce org connections end"
      description={`Salesforce ends a connection when an org has not been used for ${ORG_INACTIVITY_EXPIRATION_DAYS} days. Turning this off only stops the reminder emails - connections still end, and Jetstream still shows a warning in the app.`}
      keywords={['email', 'notification', 'expiration', 'expire', 'unsubscribe', 'org']}
      checked={enabled}
      onChange={onChange}
    />
  );
};
