import { css } from '@emotion/react';
import { TITLES } from '@jetstream/shared/constants';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { usePrimaryActionShortcut, useTitle } from '@jetstream/shared/ui-utils';
import { SplitWrapper as Split } from '@jetstream/splitjs';
import { DescribeGlobalSObjectResult, ListItem } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  ConnectedSobjectListMultiSelect,
  Icon,
  KeyboardShortcut,
  ListWithFilterMultiSelect,
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderRow,
  PageHeaderTitle,
  Tooltip,
  getAriaKeyshortcuts,
  getModifierKey,
} from '@jetstream/ui';
import { RequireMetadataApiBanner, fromAutomationControlState } from '@jetstream/ui-core';
import { selectedOrgState } from '@jetstream/ui/app-state';
import { recentHistoryItemsDb } from '@jetstream/ui/db';
import { useAtom, useAtomValue } from 'jotai';
import { Link, useNavigate } from 'react-router';
import AutomationControlHistoryButton from './AutomationControlHistoryButton';
import { AutomationMetadataType } from './automation-control-types';

const HEIGHT_BUFFER = 170;

/** TODO: include any other criteria if needed */
export function filterPermissionsSobjects(sobject: DescribeGlobalSObjectResult | null) {
  return (
    !!sobject &&
    sobject.triggerable &&
    !sobject.deprecatedAndHidden &&
    !sobject.customSetting &&
    !sobject.name.endsWith('ChangeEvent') &&
    !sobject.name.endsWith('ChgEvent') &&
    !sobject.name.endsWith('__History') &&
    !sobject.name.endsWith('__Tag') &&
    !sobject.name.endsWith('__Share')
  );
}

export const AutomationControlSelection = () => {
  useTitle(TITLES.AUTOMATION_CONTROL);

  const navigate = useNavigate();
  const selectedOrg = useAtomValue(selectedOrgState);

  const hasSelectionsMade = useAtomValue(fromAutomationControlState.hasSelectionsMade);
  const [sobjects, setSobjects] = useAtom(fromAutomationControlState.sObjectsState);
  const [selectedSObjects, setSelectedSObjects] = useAtom(fromAutomationControlState.selectedSObjectsState);

  const automationTypes = useAtomValue(fromAutomationControlState.automationTypes);
  const [selectedAutomationTypes, setSelectedAutomationTypes] = useAtom(fromAutomationControlState.selectedAutomationTypes);

  function handleSobjectChange(sobjects: DescribeGlobalSObjectResult[] | null) {
    setSobjects(sobjects);
  }
  function handleContinue() {
    if (!sobjects?.length) {
      return;
    }
    recentHistoryItemsDb.addItemToRecentHistoryItems(
      selectedOrg.uniqueId,
      'sobject',
      sobjects.map(({ name }) => name),
    );
  }

  usePrimaryActionShortcut(
    () => {
      handleContinue();
      navigate('editor');
    },
    { disabled: !hasSelectionsMade },
  );

  return (
    <Page testId="automation-control--selection-page">
      <RequireMetadataApiBanner />
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle
            icon={{ type: 'standard', icon: 'activations' }}
            label="Automation Control"
            docsPath={APP_ROUTES.AUTOMATION_CONTROL.DOCS}
          />
          <PageHeaderActions colType="actions" buttonType="separate">
            <AutomationControlHistoryButton selectedOrg={selectedOrg} onRestore={() => navigate('editor')} />
            {hasSelectionsMade && (
              <Tooltip
                openDelay={500}
                content={
                  <div className="slds-p-bottom_small">
                    <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
                  </div>
                }
              >
                <Link
                  className="slds-button slds-button_brand"
                  aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'enter'])}
                  to="editor"
                  onClick={handleContinue}
                >
                  Continue
                  <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
                </Link>
              </Tooltip>
            )}
            {!hasSelectionsMade && (
              <button className="slds-button slds-button_brand" disabled>
                Continue
                <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
              </button>
            )}
          </PageHeaderActions>
        </PageHeaderRow>
        <PageHeaderRow>
          <div
            className="slds-col_bump-left"
            css={css`
              min-height: 19px;
            `}
          >
            {!hasSelectionsMade && <span>Select one or more objects and at least one automation type</span>}
          </div>
        </PageHeaderRow>
      </PageHeader>
      <AutoFullHeightContainer
        bottomBuffer={10}
        className="slds-p-horizontal_x-small slds-scrollable_none"
        bufferIfNotRendered={HEIGHT_BUFFER}
      >
        <Split
          sizes={[50, 50]}
          minSize={[300, 300]}
          className="slds-gutters"
          css={css`
            display: flex;
            flex-direction: row;
          `}
        >
          <div className="slds-p-horizontal_x-small">
            <ConnectedSobjectListMultiSelect
              selectedOrg={selectedOrg}
              sobjects={sobjects}
              selectedSObjects={selectedSObjects}
              recentItemsEnabled
              recentItemsKey="sobject"
              filterFn={filterPermissionsSobjects}
              selectionSetSurface="automation-control"
              onSobjects={handleSobjectChange}
              onSelectedSObjects={setSelectedSObjects}
            />
          </div>

          <div className="slds-p-horizontal_x-small">
            <ListWithFilterMultiSelect
              labels={{
                listHeading: 'Automation Types',
                filter: 'Filter Automation Types',
                descriptorSingular: 'automation type',
                descriptorPlural: 'automation types',
              }}
              items={automationTypes as ListItem[]}
              selectedItems={selectedAutomationTypes}
              loading={false}
              selectionSets={{ itemType: 'automationType', surface: 'automation-control', org: selectedOrg }}
              onSelected={(items) => setSelectedAutomationTypes(items as AutomationMetadataType[])}
            />
          </div>
        </Split>
      </AutoFullHeightContainer>
    </Page>
  );
};

export default AutomationControlSelection;
