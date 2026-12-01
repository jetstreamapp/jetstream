import { css } from '@emotion/react';
import type { AccessExplanation, AccessGrant, AccessOutcome, AccessSource, AccessVerdict } from '@jetstream/feature/analysis-shared';
import { isGrantActive } from '@jetstream/feature/analysis-shared';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import { Badge, Card, Grid, Icon, ScopedNotification } from '@jetstream/ui';
import { Fragment, FunctionComponent } from 'react';
import { Link } from 'react-router';
import { AccessLevel, getAccessLevel, getHeadline } from './access-explainer-ui.utils';

const SOURCE_KIND_LABELS: Record<AccessSource['kind'], string> = {
  profile: 'Profile',
  'permission-set': 'Permission Set',
  'muting-permission-set': 'Muting Permission Set',
};

const LEVEL_STYLES: Record<AccessLevel, { color: string; icon: 'success' | 'warning' | 'error'; iconClassName: string }> = {
  full: { color: 'var(--slds-g-color-success-base-50, #2e844a)', icon: 'success', iconClassName: 'slds-icon-text-success' },
  partial: { color: 'var(--slds-g-color-warning-base-60, #dd7a01)', icon: 'warning', iconClassName: 'slds-icon-text-warning' },
  none: { color: 'var(--slds-g-color-error-base-40, #ba0517)', icon: 'error', iconClassName: 'slds-icon-text-error' },
};

type SourceRole = 'grants' | 'session' | 'muted' | 'mutes';

/** When a source plays several roles across verdicts, the one that matters most to the answer wins */
const SOURCE_ROLE_PRIORITY: Record<SourceRole, number> = { mutes: 3, grants: 2, session: 1, muted: 0 };

/** Key that keeps the same permission set apart when it is assigned directly and again through a group */
function getSourceKey(sourceId: string, groupId?: string): string {
  return `${groupId ?? 'direct'}:${sourceId}`;
}

/** How each of the user's sources took part in this answer, so the assignment list can point at the ones that matter */
function getSourceRoles(verdicts: AccessVerdict[]): Map<string, SourceRole> {
  const roles = new Map<string, SourceRole>();
  const setRole = (key: string, role: SourceRole) => {
    const current = roles.get(key);
    if (!current || SOURCE_ROLE_PRIORITY[role] > SOURCE_ROLE_PRIORITY[current]) {
      roles.set(key, role);
    }
  };
  for (const { grants } of verdicts) {
    for (const grant of grants) {
      const { source, viaGroup, effective, mutedBy } = grant;
      const key = getSourceKey(source.id, viaGroup?.id);
      if (isGrantActive(grant)) {
        setRole(key, 'grants');
      } else if (effective) {
        setRole(key, 'session');
      } else {
        setRole(key, 'muted');
      }
      mutedBy.forEach(({ id }) => setRole(getSourceKey(id, viaGroup?.id), 'mutes'));
    }
  }
  return roles;
}

const ResultIcon: FunctionComponent<{ allowed: boolean }> = ({ allowed }) => (
  <Icon
    type="utility"
    icon={allowed ? 'success' : 'error'}
    className={`slds-icon slds-icon_x-small ${allowed ? 'slds-icon-text-success' : 'slds-icon-text-error'}`}
    containerClassname="slds-icon_container slds-m-right_x-small"
    description={allowed ? 'Allowed' : 'Denied'}
  />
);

const OutcomeTile: FunctionComponent<{ outcome: AccessOutcome }> = ({ outcome: { label, allowed, reason } }) => (
  <li
    className="slds-box slds-box_x-small slds-theme_default"
    data-testid={`access-outcome-${label}`}
    css={css`
      min-width: 11rem;
      flex: 1 1 11rem;
      max-width: 22rem;
    `}
  >
    <Grid verticalAlign="center">
      <ResultIcon allowed={allowed} />
      <strong className="slds-truncate" title={label}>
        {label}
      </strong>
    </Grid>
    <p className={`slds-text-body_small slds-m-top_xx-small ${allowed ? 'slds-text-color_success' : 'slds-text-color_error'}`}>
      {allowed ? 'Allowed' : 'Denied'}
    </p>
    {reason && <p className="slds-text-body_small slds-text-color_weak">{reason}</p>}
  </li>
);

const GrantLine: FunctionComponent<{ grant: AccessGrant }> = ({ grant }) => {
  const { source, viaGroup, overriddenBy, effective, mutedBy, requiresSessionActivation } = grant;
  return (
    <li className="slds-m-bottom_xx-small">
      <Badge type={isGrantActive(grant) ? 'light' : 'default'} className="slds-m-right_xx-small">
        {SOURCE_KIND_LABELS[source.kind]}
      </Badge>
      <span
        css={css`
          text-decoration: ${effective ? 'none' : 'line-through'};
        `}
      >
        {source.label}
      </span>
      {viaGroup && <span className="slds-text-color_weak"> in group {viaGroup.label}</span>}
      {overriddenBy && <span className="slds-text-color_weak"> through {overriddenBy}</span>}
      {!effective && <span className="slds-text-color_error"> — muted by {mutedBy.map(({ label }) => label).join(', ')}</span>}
      {effective && requiresSessionActivation && (
        <span className="slds-text-color_weak"> — session-based, only applies after it is activated in a session</span>
      )}
    </li>
  );
};

const VerdictRow: FunctionComponent<{ verdict: AccessVerdict }> = ({ verdict: { permission, allowed, grants } }) => (
  <tr data-testid={`access-verdict-${permission}`}>
    <th scope="row" className="slds-cell-wrap">
      {permission}
    </th>
    <td>
      <Grid verticalAlign="center" noWrap>
        <ResultIcon allowed={allowed} />
        {allowed ? 'Allowed' : 'Denied'}
      </Grid>
    </td>
    <td className="slds-cell-wrap">
      {grants.length === 0 ? (
        <span className="slds-text-color_weak">Nothing assigned to this user grants it</span>
      ) : (
        <ul>
          {grants.map((grant, index) => (
            <GrantLine key={index} grant={grant} />
          ))}
        </ul>
      )}
    </td>
  </tr>
);

const SourceLine: FunctionComponent<{ source: AccessSource; role?: SourceRole }> = ({ source, role }) => (
  <li className="slds-m-bottom_xx-small">
    <span className="slds-text-color_weak">{SOURCE_KIND_LABELS[source.kind]}: </span>
    {source.label}
    {role === 'grants' && (
      <Badge type="success" className="slds-m-left_x-small">
        Grants access
      </Badge>
    )}
    {role === 'session' && <Badge className="slds-m-left_x-small">Needs session activation</Badge>}
    {role === 'muted' && <Badge className="slds-m-left_x-small">Grant is muted</Badge>}
    {role === 'mutes' && (
      <Badge type="warning" className="slds-m-left_x-small">
        Mutes access
      </Badge>
    )}
  </li>
);

export interface AccessExplainerResultsProps {
  explanation: AccessExplanation;
}

export const AccessExplainerResults: FunctionComponent<AccessExplainerResultsProps> = ({ explanation }) => {
  const { user, verdicts, outcomes, snapshot, caveats } = explanation;
  const level = getAccessLevel(explanation);
  const { color, icon, iconClassName } = LEVEL_STYLES[level];
  const sourceRoles = getSourceRoles(verdicts);
  const groupCount = snapshot.groups.length;
  const directSetCount = snapshot.directSources.filter(({ kind }) => kind === 'permission-set').length;

  return (
    <div data-testid="access-explainer-result">
      <div
        className="slds-box slds-theme_default slds-m-bottom_small"
        css={css`
          border-left: 0.375rem solid ${color};
        `}
      >
        <Grid verticalAlign="center">
          <Icon
            type="utility"
            icon={icon}
            className={`slds-icon slds-icon_medium ${iconClassName}`}
            containerClassname="slds-icon_container slds-m-right_small"
          />
          <div>
            <h2 className="slds-text-heading_medium" data-testid="access-explainer-headline">
              {getHeadline(explanation)}
            </h2>
            <p className="slds-text-color_weak">
              {user.username}
              {user.profileName ? ` · ${user.profileName}` : ''} · {directSetCount} {pluralizeFromNumber('permission set', directSetCount)}{' '}
              · {groupCount} {pluralizeFromNumber('permission set group', groupCount)}
            </p>
          </div>
        </Grid>
        <ul
          className="slds-m-top_small"
          css={css`
            display: flex;
            flex-wrap: wrap;
            gap: 0.5rem;
          `}
        >
          {outcomes.map((outcome) => (
            <OutcomeTile key={outcome.label} outcome={outcome} />
          ))}
        </ul>
      </div>

      {!user.isActive && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          This user is inactive and cannot log in. The answer shows what they could access if they were reactivated.
        </ScopedNotification>
      )}

      <div
        css={css`
          display: grid;
          gap: 0 1rem;
          grid-template-columns: minmax(0, 1fr);
          @media (min-width: 90rem) {
            grid-template-columns: minmax(0, 2fr) minmax(20rem, 1fr);
          }
        `}
      >
        <div>
          <Card title="Where it comes from" icon={{ type: 'standard', icon: 'portal' }} className="slds-m-bottom_small">
            <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-table_fixed-layout">
              <thead>
                <tr className="slds-line-height_reset">
                  <th
                    scope="col"
                    css={css`
                      width: 14rem;
                    `}
                  >
                    Permission
                  </th>
                  <th
                    scope="col"
                    css={css`
                      width: 8rem;
                    `}
                  >
                    Result
                  </th>
                  <th scope="col">Granted by</th>
                </tr>
              </thead>
              <tbody>
                {verdicts.map((verdict) => (
                  <VerdictRow key={verdict.permission} verdict={verdict} />
                ))}
              </tbody>
            </table>
            {level !== 'full' && (
              <p className="slds-m-top_small">
                To grant what is missing, add it to one of this user's permission sets or assign another one in{' '}
                <Link to={{ pathname: APP_ROUTES.PERMISSION_MANAGER.ROUTE, search: APP_ROUTES.PERMISSION_MANAGER.SEARCH_PARAM }}>
                  {APP_ROUTES.PERMISSION_MANAGER.TITLE}
                </Link>
                . A muted grant needs the muting permission set changed, or the permission granted outside that group.
              </p>
            )}
          </Card>
        </div>
        <div>
          <Card title={`Everything assigned to ${user.name}`} icon={{ type: 'standard', icon: 'user' }} className="slds-m-bottom_small">
            <ul>
              {snapshot.directSources.map((source) => (
                <SourceLine key={source.id} source={source} role={sourceRoles.get(getSourceKey(source.id))} />
              ))}
              {snapshot.groups.map((group) => (
                <Fragment key={group.id}>
                  <li className="slds-m-top_x-small">
                    <span className="slds-text-color_weak">Permission Set Group: </span>
                    <strong>{group.label}</strong>
                  </li>
                  <li>
                    <ul className="slds-m-left_medium">
                      {[...group.members, ...group.mutingSets].map((source) => (
                        <SourceLine key={source.id} source={source} role={sourceRoles.get(getSourceKey(source.id, group.id))} />
                      ))}
                      {group.members.length === 0 && group.mutingSets.length === 0 && (
                        <li className="slds-text-color_weak">This group has no permission sets</li>
                      )}
                    </ul>
                  </li>
                </Fragment>
              ))}
            </ul>
          </Card>

          <div className="slds-text-color_weak slds-text-body_small slds-m-bottom_medium">
            <strong>What this does not cover</strong>
            <ul className="slds-list_dotted">
              {caveats.map((caveat) => (
                <li key={caveat}>{caveat}</li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
};
