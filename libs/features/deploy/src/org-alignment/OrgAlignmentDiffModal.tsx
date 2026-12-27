import { css } from '@emotion/react';
import { formatNumber, useDisposables } from '@jetstream/shared/ui-utils';
import { delay, getErrorMessage } from '@jetstream/shared/utils';
import { SplitWrapper as Split } from '@jetstream/splitjs';
import { Maybe, SalesforceOrgUi } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  Badge,
  Checkbox,
  DisabledReasonButton,
  Grid,
  Icon,
  Modal,
  ScopedNotification,
  Spinner,
  Tooltip,
  Tree,
  TreeItems,
} from '@jetstream/ui';
import { MonacoDiffEditor, MonacoEditor } from '@jetstream/ui-core';
import { useOperationAccess } from '@jetstream/ui/app-state';
import classNames from 'classnames';
import type { editor } from 'monaco-editor';
import { Fragment, FunctionComponent, useEffect, useMemo, useRef, useState } from 'react';
import ViewOrCompareMetadataEditorSummary from '../view-or-compare-metadata/ViewOrCompareMetadataEditorSummary';
import { FileItemMetadata, FilePropertiesWithContent } from '../view-or-compare-metadata/viewOrCompareMetadataTypes';
import { getEditorLanguage } from '../view-or-compare-metadata/viewOrCompareMetadataUtils';
import { getDisplayContent } from '../view-or-compare-metadata/xmlNormalizer';
import { OrgAlignmentComponentItem, OrgAlignmentDeployDirection, OrgAlignmentDiffStatus, STATUS_LABELS } from './orgAlignmentTypes';
import { CONTAINER_PARENT_METADATA_TYPES, getDistinctOrgLabels, isComponentDeployableInDirection } from './orgAlignmentUtils';

function getStatusTooltip(status: OrgAlignmentDiffStatus, sourceLabel: string, targetLabel: string): string {
  switch (status) {
    case 'different':
      return `${sourceLabel} and ${targetLabel} are different`;
    case 'onlyInSource':
      return `This component does not exist in ${targetLabel}`;
    case 'onlyInTarget':
      return `This component does not exist in ${sourceLabel}`;
    case 'same':
      return `${sourceLabel} and ${targetLabel} are the same`;
    default:
      return 'This component could not be compared';
  }
}

function withDisplayedContent(file: FilePropertiesWithContent | undefined, content: string): FilePropertiesWithContent | undefined {
  return file && file.content != null ? { ...file, content } : file;
}

/** Components grouped by metadata type, styled the same way as the file tree of View or Compare Metadata */
function getComponentTreeItems(
  components: OrgAlignmentComponentItem[],
  orgLabels: { source: string; target: string },
): TreeItems<string>[] {
  const treeItemsByType = new Map<string, TreeItems<string>>();
  for (const { key, type, typeLabel, fullName, status } of components) {
    const typeTreeItem = treeItemsByType.get(type) ?? { id: `TYPE|${type}`, label: typeLabel, title: typeLabel, treeItems: [] };
    treeItemsByType.set(type, typeTreeItem);
    typeTreeItem.treeItems?.push({
      id: key,
      title: fullName,
      meta: key,
      label: (
        <div className="slds-grid">
          <Tooltip id={`org-alignment-diff-tree-${key}`} content={getStatusTooltip(status, orgLabels.source, orgLabels.target)}>
            <span className={status === 'same' ? 'slds-text-color_success' : 'slds-text-color_destructive'}>
              {fullName}
              {/* The status is otherwise colour and tooltip only */}
              <span className="slds-assistive-text"> ({STATUS_LABELS[status]})</span>
            </span>
          </Tooltip>
        </div>
      ),
    });
  }
  return Array.from(treeItemsByType.values());
}

export interface OrgAlignmentDiffModalProps {
  component: OrgAlignmentComponentItem;
  /** Set when several components are being viewed, they are listed in a tree next to the comparison */
  components?: OrgAlignmentComponentItem[];
  onSelectComponent?: (componentKey: string) => void;
  /** Set when a single component is being viewed and there are others to move on to */
  navigation?: { position: number; total: number; onPrevious: () => void; onNext: () => void } | null;
  /** Whether the component is selected in the results, from where several components are deployed together */
  isSelected: boolean;
  onSelectedChange: (component: OrgAlignmentComponentItem, selected: boolean) => void;
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  onLoadComponentFiles: (component: OrgAlignmentComponentItem) => Promise<OrgAlignmentComponentItem>;
  /** The direction chosen for the results, deploying the other way is not highlighted */
  deployDirection: OrgAlignmentDeployDirection;
  /** Why nothing can be deployed right now, e.g. because a comparison is running */
  deployDisabledReason?: string | null;
  onDeploySingle: (component: OrgAlignmentComponentItem, direction: OrgAlignmentDeployDirection) => void;
  onClose: () => void;
}

export const OrgAlignmentDiffModal: FunctionComponent<OrgAlignmentDiffModalProps> = ({
  component,
  components,
  onSelectComponent,
  navigation,
  isSelected,
  onSelectedChange,
  sourceOrg,
  targetOrg,
  onLoadComponentFiles,
  deployDirection,
  deployDisabledReason,
  onDeploySingle,
  onClose,
}) => {
  const deployAccess = useOperationAccess('metadata.deploy');
  const diffEditorRef = useRef<editor.IStandaloneDiffEditor | null>(null);
  const { addDisposable } = useDisposables();

  // The component is always the current one from the comparison results: its files arrive there once they are
  // retrieved, and its status follows what was retrieved
  const [shownComponentKey, setShownComponentKey] = useState(component.key);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedFileIndex, setSelectedFileIndex] = useState(0);
  const [swapped, setSwapped] = useState(false);
  const [hideUnchangedRegions, setHideUnchangedRegions] = useState(false);
  const loading = !component.filesLoaded && !loadError;

  // Choosing another component reuses the open modal, so everything that belongs to the previous one is reset
  if (component.key !== shownComponentKey) {
    setShownComponentKey(component.key);
    setLoadError(null);
    setSelectedFileIndex(0);
  }

  const latestComponentRef = useRef(component);
  const hideUnchangedRegionsRef = useRef(hideUnchangedRegions);
  useEffect(() => {
    latestComponentRef.current = component;
    hideUnchangedRegionsRef.current = hideUnchangedRegions;
  });

  // Only the key and whether the files are loaded matter here, the component itself is replaced whenever the
  // results change and its content must not be retrieved again each time
  useEffect(() => {
    if (component.filesLoaded) {
      return;
    }
    let active = true;
    onLoadComponentFiles(latestComponentRef.current).catch((ex) => {
      if (active) {
        setLoadError(getErrorMessage(ex));
      }
    });
    return () => {
      active = false;
    };
  }, [component.key, component.filesLoaded, onLoadComponentFiles]);

  const orgLabels = useMemo(() => getDistinctOrgLabels(sourceOrg, targetOrg), [sourceOrg, targetOrg]);
  const componentTreeItems = useMemo(
    () => (components && components.length > 1 ? getComponentTreeItems(components, orgLabels) : null),
    [components, orgLabels],
  );

  const activeFilePair = component.files[selectedFileIndex] || component.files[0] || null;
  const isBinaryFile = Boolean(activeFilePair?.source?.isBinary || activeFilePair?.target?.isBinary);
  const language = useMemo(() => {
    if (isBinaryFile) {
      return 'plaintext';
    }
    const fileProps = activeFilePair?.source || activeFilePair?.target;
    return fileProps ? getEditorLanguage(fileProps) : 'xml';
  }, [activeFilePair, isBinaryFile]);

  const sourceContent = useMemo(() => getDisplayContent(activeFilePair?.source), [activeFilePair]);
  const targetContent = useMemo(() => getDisplayContent(activeFilePair?.target), [activeFilePair]);

  const summaryTreeItem = useMemo<Maybe<TreeItems<FileItemMetadata>>>(() => {
    if (!activeFilePair) {
      return null;
    }
    const primary = activeFilePair.source || activeFilePair.target;
    if (!primary) {
      return null;
    }
    return {
      id: activeFilePair.fileName,
      label: activeFilePair.fileName,
      title: activeFilePair.fileName,
      meta: {
        type: component.type,
        filename: activeFilePair.fileName,
        // What is copied from here has to be what is shown
        source: withDisplayedContent(activeFilePair.source, sourceContent) as FileItemMetadata['source'],
        target: withDisplayedContent(activeFilePair.target, targetContent),
        targetHasLoaded: true,
        sourceAndTargetMatch: activeFilePair.matches,
      },
      treeItems: [],
    };
  }, [activeFilePair, component.type, sourceContent, targetContent]);

  function toggleHideUnchangedRegions(ed: Maybe<editor.IStandaloneDiffEditor>) {
    ed?.updateOptions({ hideUnchangedRegions: { enabled: false } });
    delay(100).then(() => ed?.updateOptions({ hideUnchangedRegions: { enabled: true } }));
  }

  function handleDiffEditorMount(ed: editor.IStandaloneDiffEditor) {
    diffEditorRef.current = ed;
    addDisposable(
      ed.onDidUpdateDiff(() => {
        ed.revealPosition({ column: 1, lineNumber: 1 });
        // Read from a ref: this listener is registered once and outlives the value it was created with
        if (hideUnchangedRegionsRef.current) {
          toggleHideUnchangedRegions(ed);
        } else {
          const lineChanges = ed.getLineChanges();
          if (lineChanges?.length) {
            ed.revealLineInCenter(lineChanges[0].originalStartLineNumber);
          }
        }
      }),
    );
  }

  // Source on the left and target on the right, the same as on the page
  const deployableDirections = (['B_TO_A', 'A_TO_B'] as const).filter((direction) =>
    isComponentDeployableInDirection(component, direction),
  );
  const hasSeparatelyComparedChildren = CONTAINER_PARENT_METADATA_TYPES.has(component.type);
  const orgsWithoutContent = [
    activeFilePair?.source && activeFilePair.source.content == null ? orgLabels.source : null,
    activeFilePair?.target && activeFilePair.target.content == null ? orgLabels.target : null,
  ].filter(Boolean);
  const hasNoContent = component.filesLoaded && component.files.length === 0;
  const showSingleEditor = component.status === 'onlyInSource' || component.status === 'onlyInTarget';

  const comparisonContent = (
    // The notices take their room from the editor instead of pushing it out of view
    <div
      css={css`
        display: flex;
        flex-direction: column;
        height: 100%;
      `}
    >
      {component.files.length > 1 && (
        <div className="slds-p-horizontal_small slds-p-top_x-small slds-grid slds-wrap slds-gutters_xx-small">
          {component.files.map((filePair, index) => (
            <div key={filePair.fileName} className="slds-col slds-grow-none slds-m-bottom_xx-small">
              <button
                type="button"
                className={`slds-button ${index === selectedFileIndex ? 'slds-button_brand' : 'slds-button_neutral'}`}
                onClick={() => setSelectedFileIndex(index)}
              >
                <span>{filePair.fileName.split('/').pop()}</span>
                {!filePair.matches && !showSingleEditor && (
                  <Badge type="warning" className="slds-m-left_xx-small">
                    Diff
                  </Badge>
                )}
              </button>
            </div>
          ))}
        </div>
      )}

      {loadError && (
        <ScopedNotification theme="error" className="slds-m-around_small">
          Could not retrieve metadata content: {loadError}
        </ScopedNotification>
      )}

      {(hasNoContent || orgsWithoutContent.length > 0) && (
        <ScopedNotification theme="warning" className="slds-m-around_small">
          Salesforce did not return the content of this {hasNoContent ? 'component' : `file from ${orgsWithoutContent.join(' and ')}`}.
        </ScopedNotification>
      )}

      {hasSeparatelyComparedChildren && !loading && (
        <ScopedNotification theme="light" className="slds-m-around_small">
          Parts that were compared as components of their own, such as custom fields and validation rules, are not shown here. They are
          deployed together with this component.
        </ScopedNotification>
      )}

      <ViewOrCompareMetadataEditorSummary
        activeFile={summaryTreeItem}
        sourceOrg={sourceOrg}
        targetOrg={targetOrg}
        editorType={showSingleEditor ? (component.status === 'onlyInSource' ? 'SOURCE' : 'TARGET') : 'DIFF'}
        swapped={swapped}
        onSwap={() => setSwapped((previous) => !previous)}
      />

      <div
        className="slds-is-relative"
        css={css`
          flex: 1 1 auto;
          min-height: 360px;
        `}
      >
        {loading && <Spinner />}
        {!loading && !loadError && showSingleEditor && (
          <MonacoEditor
            height="100%"
            language={language}
            options={{ readOnly: true, contextmenu: false }}
            value={component.status === 'onlyInSource' ? sourceContent : targetContent}
          />
        )}
        {!loading && !loadError && !showSingleEditor && (
          <MonacoDiffEditor
            key={`${activeFilePair?.fileName}-${swapped ? 'swapped' : 'original'}`}
            height="100%"
            language={language}
            keepCurrentModifiedModel
            keepCurrentOriginalModel
            options={{
              readOnly: true,
              contextmenu: false,
              renderSideBySide: true,
              useInlineViewWhenSpaceIsLimited: false,
            }}
            original={swapped ? targetContent : sourceContent}
            modified={swapped ? sourceContent : targetContent}
            onMount={handleDiffEditorMount}
          />
        )}
      </div>
    </div>
  );

  return (
    <Modal
      header={`${component.typeLabel}: ${component.fullName}`}
      tagline={getStatusTooltip(component.status, orgLabels.source, orgLabels.target)}
      size="lg"
      footer={
        <Grid align="spread" verticalAlign="center" wrap>
          <Grid verticalAlign="center" wrap>
            {navigation && (
              <Fragment>
                <div className="slds-m-right_x-small" role="group" aria-label="Move between components">
                  <button
                    type="button"
                    className="slds-button slds-button_icon slds-button_icon-border-filled"
                    title="Previous component"
                    disabled={navigation.position <= 1}
                    onClick={navigation.onPrevious}
                  >
                    <Icon type="utility" icon="back" className="slds-button__icon" omitContainer description="Previous component" />
                  </button>
                  <button
                    type="button"
                    className="slds-button slds-button_icon slds-button_icon-border-filled"
                    title="Next component"
                    disabled={navigation.position >= navigation.total}
                    onClick={navigation.onNext}
                  >
                    <Icon type="utility" icon="forward" className="slds-button__icon" omitContainer description="Next component" />
                  </button>
                </div>
                <span className="slds-m-right_medium slds-text-body_small slds-text-color_weak">
                  {formatNumber(navigation.position)} of {formatNumber(navigation.total)}
                </span>
              </Fragment>
            )}
            {!showSingleEditor && (
              <div className="slds-m-right_medium" role="group" aria-label="Move between changes">
                <button
                  type="button"
                  className="slds-button slds-button_neutral"
                  disabled={loading}
                  onClick={() => diffEditorRef.current?.goToDiff('previous')}
                >
                  Previous Change
                </button>
                <button
                  type="button"
                  className="slds-button slds-button_neutral"
                  disabled={loading}
                  onClick={() => diffEditorRef.current?.goToDiff('next')}
                >
                  Next Change
                </button>
              </div>
            )}
            {component.status !== 'uncomparable' && (
              <Checkbox
                id="org-alignment-diff-selected"
                className="slds-m-right_medium"
                label={deployableDirections.length > 0 ? 'Select for deployment' : 'Selected'}
                labelHelp="Selects the component in the results, so that you can deploy it together with others."
                checked={isSelected}
                onChange={(selected) => onSelectedChange(component, selected)}
              />
            )}
            {!showSingleEditor && (
              <Checkbox
                id="org-alignment-diff-hide-unchanged"
                className="slds-m-right_medium"
                label="Hide Unchanged Regions"
                checked={hideUnchangedRegions}
                onChange={(enabled) => {
                  setHideUnchangedRegions(enabled);
                  diffEditorRef.current?.updateOptions({ hideUnchangedRegions: { enabled } });
                  if (enabled) {
                    toggleHideUnchangedRegions(diffEditorRef.current);
                  }
                }}
              />
            )}
          </Grid>
          <Grid>
            {deployableDirections.map((direction) => {
              const isToTarget = direction === 'A_TO_B';
              const isPrimary = direction === deployDirection || deployableDirections.length === 1;
              return (
                <DisabledReasonButton
                  key={direction}
                  className={classNames('slds-button', isPrimary ? 'slds-button_brand' : 'slds-button_neutral')}
                  tooltipClassName="slds-m-right_x-small"
                  disabled={!deployAccess.allowed || Boolean(deployDisabledReason)}
                  disabledReason={deployAccess.deniedReason || deployDisabledReason || undefined}
                  tooltip={`Review and deploy to ${isToTarget ? orgLabels.target : orgLabels.source}`}
                  onClick={() => onDeploySingle(component, direction)}
                >
                  Deploy to {isToTarget ? 'Target' : 'Source'}
                </DisabledReasonButton>
              );
            })}
            <button type="button" className="slds-button slds-button_neutral" onClick={onClose}>
              Close
            </button>
          </Grid>
        </Grid>
      }
      onClose={onClose}
    >
      <div
        className="slds-is-relative"
        css={css`
          margin: -0.75rem -0.25rem;
        `}
      >
        <AutoFullHeightContainer fillHeight bottomBuffer={180} setHeightAttr delayForSecondTopCalc className="slds-scrollable_none">
          {componentTreeItems ? (
            <Split
              sizes={[20, 80]}
              minSize={[100, 300]}
              css={css`
                display: flex;
                flex-direction: row;
                height: 100%;
              `}
            >
              <div
                css={css`
                  overflow: auto;
                `}
              >
                <Tree
                  header="Selected Components"
                  items={componentTreeItems}
                  expandAllOnInit
                  onlyEmitOnLeafNodeClick
                  selectFirstLeafNodeOnInit
                  onSelected={({ meta }) => meta && onSelectComponent?.(meta)}
                />
              </div>
              <div
                css={css`
                  height: 100%;
                  min-width: 0;
                `}
              >
                {comparisonContent}
              </div>
            </Split>
          ) : (
            comparisonContent
          )}
        </AutoFullHeightContainer>
      </div>
    </Modal>
  );
};

export default OrgAlignmentDiffModal;
