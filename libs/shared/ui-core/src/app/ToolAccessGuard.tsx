import { canAccessTool } from '@jetstream/acl';
import { APP_ROUTES, isPathAllowedByAccessProfile } from '@jetstream/shared/ui-router';
import { isCanvasApp } from '@jetstream/shared/ui-utils';
import { EmptyState, NoAccess2Illustration } from '@jetstream/ui';
import { abilityState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Link, Outlet, useLocation } from 'react-router';

/**
 * Layout route that keeps members out of tools their team access profile does not include, so a bookmark
 * or deep link shows an explanation instead of the tool. Routes without a tool always render.
 */
export function ToolAccessGuard() {
  const location = useLocation();
  const ability = useAtomValue(abilityState);
  if (!isPathAllowedByAccessProfile(location.pathname, (tool) => canAccessTool(ability, tool))) {
    return <ToolNotAvailable />;
  }

  return <Outlet />;
}

interface ToolNotAvailableProps {
  /** Why, when it is not the tool itself that is left out of the access profile */
  description?: string;
}

export function ToolNotAvailable({ description }: ToolNotAvailableProps) {
  return (
    <div className="slds-p-around_large">
      <EmptyState
        size="large"
        headline="This tool is not available to you"
        subHeading={
          // Canvas users have no Jetstream team, Salesforce custom permissions choose their tools
          description ??
          (isCanvasApp()
            ? 'Your Salesforce administrator chooses which Jetstream tools you can use.'
            : 'Your team administrator chooses which Jetstream tools you can use with your access profile.')
        }
        illustration={<NoAccess2Illustration />}
      >
        <Link to={APP_ROUTES.HOME.ROUTE} className="slds-button slds-button_brand">
          Go to Home
        </Link>
      </EmptyState>
    </div>
  );
}
