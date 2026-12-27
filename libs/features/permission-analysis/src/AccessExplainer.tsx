import { css } from '@emotion/react';
import { AccessExplanation, AccessUser, explainAccessForUser } from '@jetstream/feature/analysis-shared';
import { TITLES } from '@jetstream/shared/constants';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { useTitle } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  EmptyState,
  Icon,
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderRow,
  PageHeaderTitle,
  ResearchIllustration,
  ScopedNotification,
  Spinner,
} from '@jetstream/ui';
import { ANALYSIS_TOOLS_PAYWALL_DESCRIPTION, ProFeaturePaywall } from '@jetstream/ui-core';
import { analysisToolsAccessState, selectedOrgState, useFeatureFlag } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent, useEffect, useMemo, useState } from 'react';
import { Navigate } from 'react-router';
import { buildQuestion, getNextStep, INITIAL_TARGET_SELECTION, TargetSelection } from './access-explainer/access-explainer-ui.utils';
import { AccessExplainerResults } from './access-explainer/AccessExplainerResults';
import { AccessExplainerTargetPicker } from './access-explainer/AccessExplainerTargetPicker';
import { AccessExplainerUserCombobox } from './access-explainer/AccessExplainerUserCombobox';

type ExplainResult = { requestKey: string; explanation?: AccessExplanation; errorMessage?: string };

/**
 * "Why can't this user do X?": pick a user and something to check, and the answer loads on its own with
 * the profile, permission set or group that grants or mutes it.
 */
const AccessExplainerContent: FunctionComponent<{ selectedOrg: SalesforceOrgUi }> = ({ selectedOrg }) => {
  const [selectedUser, setSelectedUser] = useState<AccessUser | null>(null);
  const [selection, setSelection] = useState<TargetSelection>(INITIAL_TARGET_SELECTION);
  const [refreshCount, setRefreshCount] = useState(0);
  const [result, setResult] = useState<ExplainResult | null>(null);

  const question = useMemo(() => buildQuestion(selection), [selection]);
  // Identifies exactly what is on screen, so an answer for an earlier pick is never shown for the current one
  const requestKey = selectedUser && question ? JSON.stringify([selectedUser.id, question, refreshCount]) : null;
  const currentResult = result && result.requestKey === requestKey ? result : null;
  const isExplaining = !!requestKey && !currentResult;

  useEffect(() => {
    if (!requestKey || !selectedUser || !question) {
      return;
    }
    let isCurrent = true;
    explainAccessForUser(selectedOrg, selectedUser, question)
      .then((explanation) => isCurrent && setResult({ requestKey, explanation }))
      .catch((ex) => isCurrent && setResult({ requestKey, errorMessage: getErrorMessage(ex) }));
    return () => {
      isCurrent = false;
    };
    // requestKey already captures the user, the question and the refresh count
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOrg, requestKey]);

  return (
    <Page testId="access-explainer-page">
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle
            icon={{ type: 'standard', icon: 'portal' }}
            label={APP_ROUTES.ACCESS_EXPLAINER.TITLE}
            docsPath={APP_ROUTES.ACCESS_EXPLAINER.DOCS}
          />
          <PageHeaderActions colType="actions" buttonType="separate">
            <button
              type="button"
              className="slds-button slds-button_neutral"
              disabled={!requestKey || isExplaining}
              title="Run the check again to pick up permission changes"
              onClick={() => setRefreshCount((count) => count + 1)}
            >
              <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
              Refresh
            </button>
          </PageHeaderActions>
        </PageHeaderRow>
        <PageHeaderRow>
          <p className="slds-text-color_weak">{APP_ROUTES.ACCESS_EXPLAINER.DESCRIPTION}.</p>
        </PageHeaderRow>
      </PageHeader>
      <AutoFullHeightContainer bottomBuffer={10} className="slds-p-around_small">
        <div
          css={css`
            max-width: 110rem;
          `}
        >
          <div
            className="slds-box slds-theme_default slds-m-bottom_small"
            data-testid="access-explainer-form"
            css={css`
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(16rem, 24rem));
              gap: 0.25rem 1rem;
              align-items: start;
            `}
          >
            <AccessExplainerUserCombobox selectedOrg={selectedOrg} selectedUser={selectedUser} onSelected={setSelectedUser} />
            <AccessExplainerTargetPicker selectedOrg={selectedOrg} selection={selection} onChange={setSelection} />
          </div>

          <div
            className="slds-is-relative"
            css={css`
              min-height: 10rem;
            `}
          >
            {isExplaining && <Spinner />}
            {!requestKey && (
              <EmptyState
                headline="Find out why a user can or can't do something"
                subHeading={getNextStep(!!selectedUser, selection)}
                illustration={<ResearchIllustration />}
              />
            )}
            {currentResult?.errorMessage && <ScopedNotification theme="error">{currentResult.errorMessage}</ScopedNotification>}
            {currentResult?.explanation && <AccessExplainerResults explanation={currentResult.explanation} />}
          </div>
        </div>
      </AutoFullHeightContainer>
    </Page>
  );
};

/**
 * Route shell. Gated like the other analysis tools: hidden behind the `analysis-tools` rollout flag and
 * paid-only once enabled. The content is remounted per org so nothing carries over to a different org.
 */
export const AccessExplainer: FunctionComponent = () => {
  useTitle(TITLES.ACCESS_EXPLAINER);
  const analysisToolsEnabled = useFeatureFlag('analysis-tools');
  const { hasAnalysisToolsAccess } = useAtomValue(analysisToolsAccessState);
  const selectedOrg = useAtomValue(selectedOrgState);
  if (!analysisToolsEnabled) {
    return <Navigate to={APP_ROUTES.HOME.ROUTE} replace />;
  }
  if (!hasAnalysisToolsAccess) {
    return (
      <ProFeaturePaywall
        featureLabel={APP_ROUTES.ACCESS_EXPLAINER.TITLE}
        docsPath={APP_ROUTES.ACCESS_EXPLAINER.DOCS}
        description={ANALYSIS_TOOLS_PAYWALL_DESCRIPTION}
      />
    );
  }
  if (!selectedOrg) {
    return null;
  }
  return <AccessExplainerContent key={selectedOrg.uniqueId} selectedOrg={selectedOrg} />;
};

export default AccessExplainer;
