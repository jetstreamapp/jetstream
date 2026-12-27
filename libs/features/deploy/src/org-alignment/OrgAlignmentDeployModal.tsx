import { css } from '@emotion/react';
import { MIME_TYPES } from '@jetstream/shared/constants';
import { formatNumber, getFilename, getOrgType, saveFile } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DeployOptions, DeployResult, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import {
  Badge,
  Checkbox,
  DisabledReasonButton,
  FileDownloadModal,
  Grid,
  GridCol,
  Icon,
  Modal,
  ScopedNotification,
  Spinner,
  Tooltip,
} from '@jetstream/ui';
import { fromJetstreamEvents, OrgLabelBadge } from '@jetstream/ui-core';
import { applicationCookieState, googleDriveAccessState, useOperationAccess } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import isEqual from 'lodash/isEqual';
import { Fragment, FunctionComponent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DeployMetadataToOrgStatusModal from '../deploy-to-different-org/DeployMetadataToOrgStatusModal';
import DeployMetadataOptions from '../utils/DeployMetadataOptions';
import { DeploymentSummaryList } from '../utils/DeploymentSummaryList';
import QuickDeployStatusModal from '../utils/QuickDeployStatusModal';
import { getDeployResultsExcelData } from '../utils/deploy-metadata.utils';
import { isQuickDeployableValidation } from '../utils/quick-deploy.utils';
import { PROFILE_METADATA_TYPE } from '../view-or-compare-metadata/profileRetrieve';
import { retrieveMetadataChunked } from '../view-or-compare-metadata/retrieveMetadataChunked';
import { OrgAlignmentComponentItem, OrgAlignmentDependencyFinding, OrgAlignmentDeployDirection } from './orgAlignmentTypes';
import {
  componentsToListMetadataMap,
  getDeployFromAndTo,
  getDeployToItem,
  getDeployToVersionKey,
  getDifferencesDeployedWithParents,
  getDistinctOrgLabels,
  getFailedComponentKeys,
  getKeysOfRetrievedComponents,
  getOverwrittenTargetComponentsMap,
  hasDeployToItemChanged,
  isDeployToVersionNewer,
  withDeployToItem,
} from './orgAlignmentUtils';
import { useDependencies } from './useDependencies';
import { DeployTargetItems, useDeployTargetCheck } from './useDeployTargetCheck';

const ALL_OPTIONS = new Set<keyof DeployOptions>(['checkOnly', 'ignoreWarnings', 'rollbackOnError', 'testLevel', 'runTests']);
const HIDDEN_OPTIONS = new Set<keyof DeployOptions>(['allowMissingFiles', 'autoUpdatePackage', 'purgeOnDelete', 'singlePackage']);

/** Long lists of components are cut off, they are only there to give an idea of what is affected */
const MAX_COMPONENTS_IN_NOTICE = 20;

/** Up to a number of component names, followed by how many were left out */
const ComponentNames: FunctionComponent<{ components: Pick<OrgAlignmentComponentItem, 'key' | 'type' | 'fullName'>[] }> = ({
  components,
}) => (
  <ul className="slds-list_dotted">
    {components.slice(0, MAX_COMPONENTS_IN_NOTICE).map(({ key, type, fullName }) => (
      <li key={key}>
        {type}: {fullName}
      </li>
    ))}
    {components.length > MAX_COMPONENTS_IN_NOTICE && <li>and {formatNumber(components.length - MAX_COMPONENTS_IN_NOTICE)} more</li>}
  </ul>
);

export interface OrgAlignmentDeployModalProps {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  direction: OrgAlignmentDeployDirection;
  initialSelectedComponents: OrgAlignmentComponentItem[];
  allComponents: OrgAlignmentComponentItem[];
  /** Destination org listMetadata inventory keyed by metadata type */
  destinationInventoryByType: Record<string, ListMetadataResult[]>;
  /** Metadata types whose components are kept in folders, these are listed folder by folder */
  folderTypes: ReadonlySet<string>;
  /**
   * Called with the components that were part of a deployment while the window was open, if any, and the keys of those
   * that Salesforce rejected while deploying the others
   */
  onClose: (deployedComponents: OrgAlignmentComponentItem[], failedKeys: ReadonlySet<string>) => void;
}

export const OrgAlignmentDeployModal: FunctionComponent<OrgAlignmentDeployModalProps> = ({
  sourceOrg,
  targetOrg,
  direction,
  initialSelectedComponents,
  allComponents,
  destinationInventoryByType,
  folderTypes,
  onClose,
}) => {
  const deployAccess = useOperationAccess('metadata.deploy');
  const isMounted = useRef(true);
  const { google_apiKey, google_appId, google_clientId } = useAtomValue(applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);

  const { from: deploySourceOrg, to: deployTargetOrg } = getDeployFromAndTo(sourceOrg, targetOrg, direction);
  const orgLabels = getDistinctOrgLabels(sourceOrg, targetOrg);
  const { from: sourceLabel, to: targetLabel } = getDeployFromAndTo(orgLabels.source, orgLabels.target, direction);
  const isTargetProduction = getOrgType(deployTargetOrg) === 'Production';

  const [step, setStep] = useState<'DEPENDENCIES' | 'BACKUP_AND_OPTIONS' | 'DEPLOY'>('DEPENDENCIES');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set(initialSelectedComponents.map(({ key }) => key)));
  // Everything offered for review. Unchecked components stay listed so they can be checked again.
  const [reviewKeys, setReviewKeys] = useState<string[]>(() => initialSelectedComponents.map(({ key }) => key));

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const [backupLoading, setBackupLoading] = useState(false);
  // What the downloaded backups hold, by component and version. Selecting more components, or a component that was
  // modified in the target org after it was backed up, requires a new backup or acknowledgment.
  const [backedUpVersions, setBackedUpVersions] = useState<ReadonlySet<string>>(() => new Set());
  const [componentsNotBackedUp, setComponentsNotBackedUp] = useState<OrgAlignmentComponentItem[]>([]);
  const [backupError, setBackupError] = useState<string | null>(null);
  // By version like the backups, accepting to lose one version says nothing about work that was saved afterwards
  const [acknowledgedVersions, setAcknowledgedVersions] = useState<ReadonlySet<string>>(() => new Set());

  // Default to Validate Only (checkOnly: true) so users validate before syncing
  const [deployOptions, setDeployOptions] = useState<DeployOptions>({
    allowMissingFiles: false,
    autoUpdatePackage: false,
    checkOnly: true,
    ignoreWarnings: false,
    purgeOnDelete: false,
    rollbackOnError: true,
    singlePackage: true,
    testLevel: undefined,
    runTests: [],
  });
  const [deployRunId, setDeployRunId] = useState(0);
  const [optionsResetKey, setOptionsResetKey] = useState(0);
  // Set once a validation has succeeded. The package is deployed as is afterwards, the source org can change while the
  // user is reviewing the results.
  const [validation, setValidation] = useState<{
    options: DeployOptions;
    /** Null when it is too large to be deployed from the browser */
    validatedPackage: string | null;
    /** Set when Salesforce can deploy the validated package without running the tests again */
    quickDeployValidationId: string | null;
  } | null>(null);
  // With other options, what was validated is not what would be deployed. Switching off Validate Only is what comes next.
  const validationSucceeded = !!validation && isEqual({ ...validation.options, checkOnly: null }, { ...deployOptions, checkOnly: null });
  const validatedPackage = validationSucceeded ? validation.validatedPackage : null;
  const quickDeployValidationId = validationSucceeded ? validation.quickDeployValidationId : null;
  const canDeployWhatWasValidated = !!validatedPackage || !!quickDeployValidationId;
  const handleValidationSucceeded = useCallback(
    (deployedPackage: string | null, results: DeployResult) =>
      setValidation({
        options: deployOptions,
        validatedPackage: deployedPackage,
        quickDeployValidationId: isQuickDeployableValidation(results) ? results.id : null,
      }),
    [deployOptions],
  );
  // Set while a deployment of an earlier validation is shown
  const [activeQuickDeployId, setActiveQuickDeployId] = useState<string | null>(null);
  // Leaving the step abandons the check, a deployment must not start from a review the user has gone back to change
  const confirmTargetIdRef = useRef(0);
  const [isConfirmingTarget, setIsConfirmingTarget] = useState(false);
  const [deploymentStoppedReason, setDeploymentStoppedReason] = useState<string | null>(null);
  const deployedComponentsRef = useRef(new Map<string, OrgAlignmentComponentItem>());
  const failedKeysRef = useRef<ReadonlySet<string>>(new Set());
  const [downloadResultsModalOpen, setDownloadResultsModalOpen] = useState(false);
  const [deployResultsData, setDeployResultsData] = useState<Record<string, unknown[]>>();

  const {
    componentsByKey: allComponentsByKey,
    selectedComponents,
    loading: dependenciesLoading,
    findings: dependencyFindings,
    toolingApiError,
    canCheckReferences,
    recheck: recheckDependencies,
  } = useDependencies({
    deploySourceOrg,
    deployTargetOrg,
    selectedKeys,
    comparedComponents: allComponents,
    targetInventoryByType: destinationInventoryByType,
    direction,
    deployTargetLabel: targetLabel,
  });

  const { targetItems, targetCheckLoading, targetCheckError, checkTarget, cancelTargetCheck } = useDeployTargetCheck(
    deployTargetOrg,
    folderTypes,
  );

  /** The components with what the target org has according to the latest check */
  const getCurrentComponents = useCallback(
    (latestTargetItems: DeployTargetItems | null) =>
      selectedComponents.map((component) =>
        latestTargetItems?.has(component.key) ? withDeployToItem(component, latestTargetItems.get(component.key), direction) : component,
      ),
    [direction, selectedComponents],
  );
  const currentComponents = useMemo(() => getCurrentComponents(targetItems), [getCurrentComponents, targetItems]);

  const selectedMetadataMap = useMemo(() => componentsToListMetadataMap(selectedComponents, direction), [direction, selectedComponents]);

  const overwrittenComponents = useMemo(
    () => currentComponents.filter((component) => getDeployToItem(component, direction)),
    [currentComponents, direction],
  );
  const overwrittenCount = overwrittenComponents.length;

  const componentsChangedSinceComparison = useMemo(
    () => selectedComponents.filter((component, i) => hasDeployToItemChanged(component, currentComponents[i], direction)),
    [currentComponents, direction, selectedComponents],
  );
  const componentsNewerInTarget = useMemo(
    () => currentComponents.filter((component) => isDeployToVersionNewer(component, direction)),
    [currentComponents, direction],
  );
  const differencesDeployedWithParents = useMemo(
    () => getDifferencesDeployedWithParents(selectedComponents, allComponents, direction),
    [allComponents, direction, selectedComponents],
  );

  /** Whether everything a deployment would overwrite was backed up, or the user has accepted going without */
  function isBackupSatisfied(components: OrgAlignmentComponentItem[]) {
    return components
      .filter((component) => getDeployToItem(component, direction))
      .every((component) => {
        const versionKey = getDeployToVersionKey(component, direction);
        return backedUpVersions.has(versionKey) || acknowledgedVersions.has(versionKey);
      });
  }

  const backupCompleted =
    overwrittenCount > 0 && overwrittenComponents.every((component) => backedUpVersions.has(getDeployToVersionKey(component, direction)));
  const acknowledgeWithoutBackup =
    overwrittenCount > 0 &&
    overwrittenComponents.every((component) => acknowledgedVersions.has(getDeployToVersionKey(component, direction)));

  // A dependency is listed once, along with every selected component that requires it
  const dependencyGroups = useMemo(() => {
    const groupsByDependency = new Map<
      string,
      { finding: OrgAlignmentDependencyFinding; addableComponentKey?: string; requiredBy: string[] }
    >();
    // Findings are ordered by severity, so the first one of a dependency is the most severe
    for (const finding of dependencyFindings) {
      const dependencyKey = `${finding.referencedType}:${finding.referencedName}`;
      const group = groupsByDependency.get(dependencyKey) ?? { finding, requiredBy: [] };
      groupsByDependency.set(dependencyKey, group);
      group.addableComponentKey = group.addableComponentKey ?? finding.addableComponentKey;
      const requiredBy = `${finding.sourceComponentType}: ${finding.sourceComponentName}`;
      if (!group.requiredBy.includes(requiredBy)) {
        group.requiredBy.push(requiredBy);
      }
    }
    return Array.from(groupsByDependency.values());
  }, [dependencyFindings]);

  const missingCount = dependencyGroups.filter(({ finding }) => finding.severity === 'missing').length;
  const differsCount = dependencyGroups.filter(({ finding }) => finding.severity === 'differs').length;
  const externalCount = dependencyGroups.filter(({ finding }) => finding.severity === 'external').length;

  const addableMissingKeys = useMemo(
    () =>
      Array.from(
        new Set(
          dependencyFindings
            .filter((finding) => finding.severity === 'missing' && finding.addableComponentKey)
            .map((finding) => finding.addableComponentKey as string),
        ),
      ),
    [dependencyFindings],
  );

  function handleClose() {
    onClose(Array.from(deployedComponentsRef.current.values()), failedKeysRef.current);
  }

  const handleDeploySucceeded = useCallback(
    (results: DeployResult) => {
      selectedComponents.forEach((component) => deployedComponentsRef.current.set(component.key, component));
      failedKeysRef.current = getFailedComponentKeys(results);
    },
    [selectedComponents],
  );

  function abandonTargetConfirmation() {
    confirmTargetIdRef.current += 1;
    setIsConfirmingTarget(false);
  }

  function handleBackToDependencies() {
    abandonTargetConfirmation();
    cancelTargetCheck();
    setStep('DEPENDENCIES');
  }

  function handleGoToBackupStep() {
    abandonTargetConfirmation();
    setDeploymentStoppedReason(null);
    setStep('BACKUP_AND_OPTIONS');
    checkTarget(selectedComponents);
  }

  function toggleSelectedKey(key: string, checked: boolean) {
    // What was validated is no longer what would be deployed
    setValidation(null);
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      if (checked) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }

  function includeComponents(componentKeys: string[]) {
    setValidation(null);
    setSelectedKeys((previous) => new Set([...previous, ...componentKeys]));
    setReviewKeys((previous) => Array.from(new Set([...previous, ...componentKeys])));
  }

  function handleIncludeDependency(componentKey: string) {
    includeComponents([componentKey]);
  }

  function handleIncludeAllMissing() {
    includeComponents(addableMissingKeys);
  }

  async function handleDownloadTargetBackup() {
    if (overwrittenCount === 0) {
      return;
    }
    setBackupLoading(true);
    setBackupError(null);
    setComponentsNotBackedUp([]);
    try {
      const { zip, fileProperties } = await retrieveMetadataChunked(
        deployTargetOrg,
        getOverwrittenTargetComponentsMap(overwrittenComponents, direction),
        { isCanceled: () => !isMounted.current, requireCompleteZip: true },
      );
      // Salesforce leaves out components it cannot return without failing, those were not backed up
      const retrievedKeys = getKeysOfRetrievedComponents(overwrittenComponents, fileProperties);
      if (retrievedKeys.size === 0) {
        throw new Error('Salesforce did not return any of the components.');
      }
      const buffer = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE', compressionOptions: { level: 5 } });
      // Closing the modal abandons the backup, a file must not be saved after the user has moved on
      if (!isMounted.current) {
        return;
      }
      const filename = `${getFilename(deployTargetOrg, ['org-alignment-backup'])}.zip`;
      saveFile(buffer, filename, MIME_TYPES.ZIP);
      const backedUpComponents = overwrittenComponents.filter(({ key }) => retrievedKeys.has(key));
      setBackedUpVersions(
        (previous) => new Set([...previous, ...backedUpComponents.map((component) => getDeployToVersionKey(component, direction))]),
      );
      setComponentsNotBackedUp(overwrittenComponents.filter(({ key }) => !retrievedKeys.has(key)));
    } catch (ex) {
      if (isMounted.current) {
        setBackupError(getErrorMessage(ex));
      }
    } finally {
      if (isMounted.current) {
        setBackupLoading(false);
      }
    }
  }

  /**
   * Looks at the target org once more right before anything is overwritten. Returns to the backup step when that
   * includes something that was not backed up, e.g. because someone changed it in the meantime.
   */
  async function confirmTargetIsCovered(): Promise<boolean> {
    const confirmTargetId = ++confirmTargetIdRef.current;
    setIsConfirmingTarget(true);
    setDeploymentStoppedReason(null);
    const latestTargetItems = await checkTarget(selectedComponents);
    if (!isMounted.current || confirmTargetIdRef.current !== confirmTargetId) {
      return false;
    }
    setIsConfirmingTarget(false);
    if (latestTargetItems && isBackupSatisfied(getCurrentComponents(latestTargetItems))) {
      return true;
    }
    if (latestTargetItems) {
      setDeploymentStoppedReason(
        `Nothing was deployed. ${targetLabel} has changed and the deployment would overwrite something that was not backed up. Review what is affected below.`,
      );
    }
    handleSwitchToActualDeploy();
    setStep('BACKUP_AND_OPTIONS');
    return false;
  }

  async function handleStartDeploy(checkOnly = Boolean(deployOptions.checkOnly)) {
    setDeploymentStoppedReason(null);
    if (checkOnly) {
      // The outcome of an earlier validation says nothing about the one that is starting
      setValidation(null);
    } else if (!(await confirmTargetIsCovered())) {
      return;
    }
    setDeployOptions((previous) => ({ ...previous, checkOnly }));
    setActiveQuickDeployId(checkOnly ? null : quickDeployValidationId);
    setDeployRunId((previous) => previous + 1);
    setStep('DEPLOY');
  }

  /**
   * From a successful validation: deploys right away, unless a backup of what will be overwritten is still owed or
   * something other than the validated package would be deployed
   */
  function handleDeployAfterValidation() {
    if (backupSatisfied && canDeployWhatWasValidated) {
      handleStartDeploy(false);
      return;
    }
    handleSwitchToActualDeploy();
    handleGoToBackupStep();
  }

  function handleSwitchToActualDeploy() {
    setDeployOptions((previous) => ({ ...previous, checkOnly: false }));
    setOptionsResetKey((previous) => previous + 1);
  }

  function handleDeployResultsDownload(deployResults: DeployResult, deploymentUrl: string) {
    setDeployResultsData(getDeployResultsExcelData(deployResults, deploymentUrl));
    setDownloadResultsModalOpen(true);
  }

  /** Salesforce refused the validation, or could not be reached. What was validated is deployed as a regular deployment next. */
  function handleGoBackFromQuickDeploy() {
    setActiveQuickDeployId(null);
    setValidation((previous) => (previous ? { ...previous, quickDeployValidationId: null } : previous));
    handleGoToBackupStep();
  }

  let invalidOptionsReason: string | null = null;
  if (deployOptions.testLevel === 'RunSpecifiedTests' && !deployOptions.runTests?.length) {
    invalidOptionsReason = 'Specify at least one test class when running specified tests';
  } else if (isTargetProduction && deployOptions.testLevel === 'NoTestRun') {
    invalidOptionsReason = 'Production orgs do not allow a deployment without tests, choose another option for the unit tests';
  } else if (isTargetProduction && !deployOptions.rollbackOnError) {
    invalidOptionsReason = 'Production orgs require Rollback on Error';
  }
  const isOptionsValid = selectedComponents.length > 0 && !invalidOptionsReason;

  const backupSatisfied = isBackupSatisfied(currentComponents);
  const canStartDeploy =
    deployAccess.allowed &&
    isOptionsValid &&
    !isConfirmingTarget &&
    (deployOptions.checkOnly || (backupSatisfied && !targetCheckLoading && !targetCheckError && !backupLoading));

  let startDisabledReason: string | undefined;
  if (!deployAccess.allowed) {
    startDisabledReason = deployAccess.deniedReason;
  } else if (!isOptionsValid) {
    startDisabledReason = invalidOptionsReason ?? 'Select at least one component to deploy';
  } else if (targetCheckLoading) {
    startDisabledReason = `Checking what ${targetLabel} has now`;
  } else if (targetCheckError) {
    startDisabledReason = `${targetLabel} has to be checked before anything is overwritten`;
  } else if (!backupSatisfied) {
    startDisabledReason = 'Download a backup first, or accept deploying without one';
  }

  let afterValidationLabel = 'Back Up and Deploy';
  if (targetCheckLoading) {
    afterValidationLabel = `Checking ${targetLabel}...`;
  } else if (backupSatisfied) {
    afterValidationLabel = canDeployWhatWasValidated ? `Deploy to ${targetLabel}` : 'Continue to Deploy';
  }

  if (step === 'DEPLOY') {
    return (
      <Fragment>
        {activeQuickDeployId && (
          <QuickDeployStatusModal
            key={deployRunId}
            destinationOrg={deployTargetOrg}
            validationId={activeQuickDeployId}
            historyContext={{ sourceOrg: deploySourceOrg, metadata: selectedMetadataMap }}
            hideModal={downloadResultsModalOpen}
            onDeploySucceeded={handleDeploySucceeded}
            onGoBack={handleGoBackFromQuickDeploy}
            onClose={handleClose}
            onDownload={handleDeployResultsDownload}
          />
        )}
        {!activeQuickDeployId && (
          <DeployMetadataToOrgStatusModal
            key={deployRunId}
            hideModal={downloadResultsModalOpen}
            sourceOrg={deploySourceOrg}
            destinationOrg={deployTargetOrg}
            selectedMetadata={selectedMetadataMap}
            deployOptions={deployOptions}
            afterValidationAction={
              deployAccess.allowed
                ? {
                    label: afterValidationLabel,
                    disabled: targetCheckLoading,
                    onClick: handleDeployAfterValidation,
                  }
                : undefined
            }
            // Quick Deploy would skip the backup of what is overwritten, the action above leads to it instead
            allowQuickDeploy={deployAccess.allowed && backupSatisfied}
            onBeforeQuickDeploy={confirmTargetIsCovered}
            packageToDeploy={deployOptions.checkOnly ? null : validatedPackage}
            onValidationSucceeded={handleValidationSucceeded}
            onDeploySucceeded={handleDeploySucceeded}
            onGoBack={handleGoToBackupStep}
            onClose={handleClose}
            onDownload={handleDeployResultsDownload}
          />
        )}
        {downloadResultsModalOpen && deployResultsData && (
          <FileDownloadModal
            modalHeader="Download Deploy Results"
            org={deployTargetOrg}
            googleIntegrationEnabled={hasGoogleDriveAccess}
            googleShowUpgradeToPro={googleShowUpgradeToPro}
            google_apiKey={google_apiKey}
            google_appId={google_appId}
            google_clientId={google_clientId}
            fileNameParts={['org-alignment-deploy-results']}
            allowedTypes={['xlsx']}
            data={deployResultsData}
            onModalClose={() => setDownloadResultsModalOpen(false)}
            emitUploadToGoogleEvent={fromJetstreamEvents.emit}
          />
        )}
      </Fragment>
    );
  }

  // Salesforce only includes the parts of a profile that relate to the other components of the same request, so
  // a deployment (and its backup) carries less of a profile than the comparison, which retrieves all of it
  const profileNotice = selectedComponents.some(({ type }) => type === PROFILE_METADATA_TYPE) && (
    <ScopedNotification theme="warning" className="slds-m-bottom_small">
      <strong>Profiles are deployed partially.</strong> Salesforce only deploys a profile's access to objects, fields, Apex classes,
      Visualforce pages, tabs, layouts, record types, apps and flows for the components that are part of this deployment. Other differences
      shown in the comparison are not deployed, and the backup is limited in the same way. Include the related components to deploy their
      access, and compare again afterwards to confirm the result.
    </ScopedNotification>
  );

  const parentNotice = differencesDeployedWithParents.length > 0 && (
    <ScopedNotification theme="warning" className="slds-m-bottom_small">
      <strong>
        {differencesDeployedWithParents.length === 1
          ? '1 difference that is not selected will be deployed as well.'
          : `${formatNumber(differencesDeployedWithParents.length)} differences that are not selected will be deployed as well.`}
      </strong>{' '}
      Objects, custom labels and workflows are deployed as whole files with everything in them, such as every custom field, validation rule,
      record type and list view of an object. To deploy only some of these, select them and leave out the object itself.
      <details className="slds-m-top_xx-small">
        <summary>Show what is included</summary>
        <ComponentNames components={differencesDeployedWithParents} />
      </details>
    </ScopedNotification>
  );

  const newerInTargetNotice = componentsNewerInTarget.length > 0 && (
    <ScopedNotification theme="warning" className="slds-m-bottom_small">
      <strong>
        {formatNumber(componentsNewerInTarget.length)} selected {componentsNewerInTarget.length === 1 ? 'component was' : 'components were'}{' '}
        modified more recently in {targetLabel}.
      </strong>{' '}
      Make sure the deployment does not replace newer work.
      <details className="slds-m-top_xx-small">
        <summary>Show components</summary>
        <ComponentNames components={componentsNewerInTarget} />
      </details>
    </ScopedNotification>
  );

  const directionTagline = (
    <div className="slds-align_absolute-center">
      <span>Deploying from</span>
      <span className="slds-m-horizontal_xx-small">
        <OrgLabelBadge org={deploySourceOrg} />
      </span>
      <Icon type="utility" icon="forward" className="slds-icon slds-icon-text-default slds-icon_x-small" omitContainer />
      <span className="slds-m-left_xx-small">
        <OrgLabelBadge org={deployTargetOrg} />
      </span>
    </div>
  );

  if (step === 'DEPENDENCIES') {
    const groupedSelection = reviewKeys.reduce<Record<string, OrgAlignmentComponentItem[]>>((acc, key) => {
      const item = allComponentsByKey.get(key);
      if (item) {
        acc[item.typeLabel] = acc[item.typeLabel] || [];
        acc[item.typeLabel].push(item);
      }
      return acc;
    }, {});

    return (
      <Modal
        header="Review Components and Dependencies"
        tagline={directionTagline}
        size="lg"
        closeOnBackdropClick={false}
        footer={
          <Grid align="spread" verticalAlign="center">
            <div className="slds-text-body_small slds-text-color_weak">
              {formatNumber(selectedComponents.length)} {selectedComponents.length === 1 ? 'component' : 'components'} selected (
              {formatNumber(overwrittenCount)} will overwrite existing metadata in {targetLabel})
            </div>
            <Grid>
              <button type="button" className="slds-button slds-button_neutral slds-m-right_x-small" onClick={handleClose}>
                Cancel
              </button>
              <DisabledReasonButton
                className="slds-button slds-button_brand"
                disabled={!deployAccess.allowed || selectedComponents.length === 0}
                disabledReason={!deployAccess.allowed ? deployAccess.deniedReason : 'Select at least one component to deploy'}
                onClick={handleGoToBackupStep}
              >
                Continue to Backup &amp; Validate
                <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" omitContainer />
              </DisabledReasonButton>
            </Grid>
          </Grid>
        }
        onClose={handleClose}
      >
        {profileNotice}
        {parentNotice}
        {newerInTargetNotice}
        <Grid wrap>
          <GridCol size={12} sizeLarge={5} className="slds-p-right_small slds-border_right">
            <h3 className="slds-text-heading_small slds-m-bottom_x-small">
              Selected Components ({formatNumber(selectedComponents.length)})
            </h3>
            <div
              className="slds-scrollable_y"
              css={css`
                max-height: 48vh;
              `}
            >
              {Object.entries(groupedSelection).map(([typeLabel, items]) => (
                <div key={typeLabel} className="slds-m-bottom_small">
                  <div className="slds-text-title_caps slds-text-color_weak slds-m-bottom_xx-small">
                    {typeLabel} ({items.length})
                  </div>
                  {items.map((item) => {
                    const willOverwrite = Boolean(getDeployToItem(item, direction));
                    return (
                      <div key={item.key} className="slds-p-vertical_xxx-small">
                        <Checkbox
                          id={`align-deploy-select-${item.key}`}
                          checked={selectedKeys.has(item.key)}
                          onChange={(checked) => toggleSelectedKey(item.key, checked)}
                          label={
                            <span>
                              <span>{item.fullName}</span>
                              <Tooltip
                                id={`align-deploy-impact-${item.key}`}
                                content={
                                  willOverwrite
                                    ? `Already exists in ${targetLabel}. Deploying replaces it with the version from ${sourceLabel}. You can download a backup on the next step.`
                                    : `Does not exist in ${targetLabel} and will be created.`
                                }
                              >
                                <Badge type={willOverwrite ? 'warning' : 'light'} className="slds-m-left_x-small">
                                  {willOverwrite ? 'Overwrite' : 'New'}
                                </Badge>
                              </Tooltip>
                            </span>
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </GridCol>

          <GridCol size={12} sizeLarge={7} className="slds-p-left_medium slds-is-relative">
            <Grid align="spread" verticalAlign="center" className="slds-m-bottom_x-small">
              <h3 className="slds-text-heading_small">Dependency Check</h3>
              <Grid>
                {addableMissingKeys.length > 0 && (
                  <button type="button" className="slds-button slds-button_brand slds-m-right_xx-small" onClick={handleIncludeAllMissing}>
                    Add {addableMissingKeys.length === 1 ? 'Missing' : `All ${formatNumber(addableMissingKeys.length)} Missing`}
                  </button>
                )}
                <button
                  type="button"
                  className="slds-button slds-button_neutral"
                  disabled={dependenciesLoading}
                  onClick={recheckDependencies}
                >
                  Recheck
                </button>
              </Grid>
            </Grid>

            <ScopedNotification theme="light" className="slds-m-bottom_small">
              Salesforce cannot identify every dependency, so this check may miss some and may flag others that are not required. Validate
              the deployment to be sure.
            </ScopedNotification>

            {toolingApiError && (
              <ScopedNotification theme="warning" className="slds-m-bottom_small">
                The dependency check is incomplete ({toolingApiError}). Dependencies may be missing from the results below, choose Recheck
                to try again.
              </ScopedNotification>
            )}

            <div
              className="slds-is-relative slds-scrollable_y"
              css={css`
                max-height: 36vh;
                min-height: 120px;
              `}
            >
              {dependenciesLoading && <Spinner size="small" />}
              {!canCheckReferences && dependencyFindings.length === 0 && (
                <ScopedNotification theme="info">
                  Salesforce cannot report what the selected components refer to. Validate the deployment to find out if anything is
                  missing.
                </ScopedNotification>
              )}
              {canCheckReferences && !dependenciesLoading && !toolingApiError && dependencyFindings.length === 0 && (
                <ScopedNotification theme="success">No missing dependencies were detected for the selected components.</ScopedNotification>
              )}
              {!dependenciesLoading && dependencyFindings.length > 0 && (
                <Fragment>
                  <div className="slds-m-bottom_x-small">
                    {missingCount > 0 && (
                      <Badge type="error" className="slds-m-right_xx-small">
                        {formatNumber(missingCount)} potentially missing
                      </Badge>
                    )}
                    {differsCount > 0 && (
                      <Badge type="warning" className="slds-m-right_xx-small">
                        {formatNumber(differsCount)} different in {targetLabel}
                      </Badge>
                    )}
                    {externalCount > 0 && <Badge type="light">{formatNumber(externalCount)} could not be checked</Badge>}
                  </div>
                  <ul className="slds-has-dividers_bottom-space">
                    {dependencyGroups.map(({ finding, addableComponentKey, requiredBy }) => (
                      <li key={`${finding.referencedType}:${finding.referencedName}`} className="slds-item slds-p-vertical_x-small">
                        <Grid align="spread" verticalAlign="start">
                          <div className="slds-grow slds-m-right_small">
                            <div>
                              <Badge
                                type={finding.severity === 'missing' ? 'error' : finding.severity === 'differs' ? 'warning' : 'light'}
                                className="slds-m-right_x-small"
                              >
                                {finding.severity === 'missing'
                                  ? 'Missing'
                                  : finding.severity === 'differs'
                                    ? 'Different'
                                    : finding.referencedNamespace
                                      ? 'Managed Package'
                                      : 'Not Checked'}
                              </Badge>
                              <strong>
                                {finding.referencedType}: {finding.referencedName}
                              </strong>
                            </div>
                            <div className="slds-text-body_small slds-text-color_weak slds-m-top_xxx-small">{finding.message}</div>
                            <div className="slds-text-body_small slds-text-color_weak slds-m-top_xxx-small">
                              Required by:
                              <ul className="slds-list_dotted">
                                {requiredBy.map((requiredByLabel) => (
                                  <li key={requiredByLabel}>{requiredByLabel}</li>
                                ))}
                              </ul>
                            </div>
                          </div>
                          {addableComponentKey && !selectedKeys.has(addableComponentKey) && (
                            <button
                              type="button"
                              className="slds-button slds-button_neutral"
                              onClick={() => handleIncludeDependency(addableComponentKey)}
                            >
                              Add
                            </button>
                          )}
                        </Grid>
                      </li>
                    ))}
                  </ul>
                </Fragment>
              )}
            </div>
          </GridCol>
        </Grid>
      </Modal>
    );
  }

  return (
    <Modal
      header="Back Up and Deploy"
      tagline={directionTagline}
      size="lg"
      closeOnBackdropClick={false}
      footer={
        <Grid align="spread" verticalAlign="center">
          <button type="button" className="slds-button slds-button_neutral" onClick={handleBackToDependencies}>
            <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
            Back to Components
          </button>
          <Grid>
            <button type="button" className="slds-button slds-button_neutral slds-m-right_x-small" onClick={handleClose}>
              Cancel
            </button>
            <DisabledReasonButton
              className="slds-button slds-button_brand"
              disabled={!canStartDeploy}
              disabledReason={startDisabledReason}
              onClick={() => handleStartDeploy()}
            >
              {isConfirmingTarget
                ? 'Checking for changes...'
                : deployOptions.checkOnly
                  ? 'Validate Deployment'
                  : `Deploy to ${targetLabel}`}
            </DisabledReasonButton>
          </Grid>
        </Grid>
      }
      onClose={handleClose}
    >
      {isTargetProduction && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          <strong>{targetLabel} is a production org.</strong> Validate the deployment and download a backup before you deploy.
        </ScopedNotification>
      )}
      {deploymentStoppedReason && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {deploymentStoppedReason}
        </ScopedNotification>
      )}
      {targetCheckError && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {targetLabel} could not be checked for changes made since the comparison ({targetCheckError}). You can validate, but not deploy
          until the check succeeds.{' '}
          <button type="button" className="slds-button" disabled={targetCheckLoading} onClick={() => checkTarget(selectedComponents)}>
            Check Again
          </button>
        </ScopedNotification>
      )}
      {componentsChangedSinceComparison.length > 0 && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          <strong>
            {targetLabel} has changed since the comparison: {formatNumber(componentsChangedSinceComparison.length)} selected{' '}
            {componentsChangedSinceComparison.length === 1 ? 'component was' : 'components were'} created, modified or deleted there.
          </strong>{' '}
          The backup includes the current versions. Compare again to review what is different now.
          <details className="slds-m-top_xx-small">
            <summary>Show components</summary>
            <ComponentNames components={componentsChangedSinceComparison} />
          </details>
        </ScopedNotification>
      )}

      <Grid wrap>
        <GridCol size={12} sizeLarge={6} className="slds-p-right_medium slds-border_right">
          <h3 className="slds-text-heading_small slds-m-bottom_x-small">Back up {targetLabel}</h3>
          {targetCheckLoading && (
            <p className="slds-text-body_small slds-text-color_weak slds-m-bottom_x-small">Checking what {targetLabel} has now...</p>
          )}
          {overwrittenCount === 0 && targetCheckError && (
            <p className="slds-m-bottom_medium">It is not known whether anything will be overwritten.</p>
          )}
          {overwrittenCount === 0 && !targetCheckError && !targetCheckLoading && (
            <ScopedNotification theme="success" className="slds-m-bottom_medium">
              There is nothing to back up. None of the selected components exist in {targetLabel} yet.
            </ScopedNotification>
          )}
          {overwrittenCount > 0 && (
            <div className="slds-box slds-box_small slds-m-bottom_medium">
              <p className="slds-m-bottom_x-small">
                <strong>{formatNumber(overwrittenCount)}</strong> of {formatNumber(selectedComponents.length)} selected components already
                exist in <strong>{targetLabel}</strong> and will be overwritten. Deploy the backup to restore them. It does not remove
                components that were new.
              </p>
              {backupError && (
                <ScopedNotification theme="error" className="slds-m-bottom_x-small">
                  Backup failed: {backupError}
                </ScopedNotification>
              )}
              {componentsNotBackedUp.length > 0 && (
                <ScopedNotification theme="warning" className="slds-m-bottom_x-small">
                  Salesforce did not return {formatNumber(componentsNotBackedUp.length)} of the components, they are not in the backup:
                  <ComponentNames components={componentsNotBackedUp} />
                </ScopedNotification>
              )}
              {backupCompleted && (
                <ScopedNotification theme="success" className="slds-m-bottom_x-small">
                  Backup downloaded.
                </ScopedNotification>
              )}
              <Grid verticalAlign="center" className="slds-m-bottom_x-small">
                <button
                  type="button"
                  className="slds-button slds-button_neutral"
                  disabled={backupLoading || targetCheckLoading || isConfirmingTarget}
                  onClick={handleDownloadTargetBackup}
                >
                  <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
                  {backupLoading
                    ? 'Retrieving Backup...'
                    : backupCompleted
                      ? 'Download Backup Again'
                      : `Download Backup (${formatNumber(overwrittenCount)} ${overwrittenCount === 1 ? 'component' : 'components'})`}
                </button>
              </Grid>
              {!backupCompleted && !deployOptions.checkOnly && (
                <Checkbox
                  id="org-alignment-skip-backup-ack"
                  label="Deploy without downloading a backup"
                  checked={acknowledgeWithoutBackup}
                  disabled={targetCheckLoading || isConfirmingTarget}
                  onChange={(checked) =>
                    setAcknowledgedVersions(
                      new Set(checked ? overwrittenComponents.map((component) => getDeployToVersionKey(component, direction)) : []),
                    )
                  }
                />
              )}
            </div>
          )}

          <h3 className="slds-text-heading_small slds-m-bottom_x-small">Validate and deploy</h3>
          {validationSucceeded && deployOptions.checkOnly ? (
            <ScopedNotification theme="success" className="slds-m-bottom_x-small">
              <Grid align="spread" verticalAlign="center" wrap>
                <span className="slds-m-right_x-small">Validation succeeded. Nothing was changed in {targetLabel}.</span>
                <button type="button" className="slds-button slds-button_neutral" onClick={handleSwitchToActualDeploy}>
                  Switch to Deploy
                </button>
              </Grid>
            </ScopedNotification>
          ) : validationSucceeded ? (
            <ScopedNotification theme={canDeployWhatWasValidated ? 'info' : 'warning'} className="slds-m-bottom_x-small">
              Validation succeeded.{' '}
              {!backupSatisfied &&
                `Download a backup of the ${overwrittenCount === 1 ? 'component' : `${formatNumber(overwrittenCount)} components`} that will be overwritten, then deploy. `}
              {canDeployWhatWasValidated
                ? `The package that was validated will be deployed as is${quickDeployValidationId ? ', without running the tests again' : ''}. Validate again to include changes made in ${sourceLabel} since.`
                : `The validated package is too large to deploy from the browser, so the components will be retrieved from ${sourceLabel} again. Changes made there since the validation will be included.`}
            </ScopedNotification>
          ) : deployOptions.checkOnly ? (
            <ScopedNotification theme="light" className="slds-m-bottom_x-small">
              <strong>Validate Only is on.</strong> Salesforce checks the deployment and runs the tests without changing anything in{' '}
              {targetLabel}. You can deploy right after a successful validation.
            </ScopedNotification>
          ) : (
            <ScopedNotification theme="warning" className="slds-m-bottom_x-small">
              This deployment has not been validated with these options. Turn on <strong>Validate Only</strong> to check it first.
            </ScopedNotification>
          )}
          <DeployMetadataOptions
            key={optionsResetKey}
            deployOptions={deployOptions}
            hiddenOptions={HIDDEN_OPTIONS}
            disabledOptions={isConfirmingTarget ? ALL_OPTIONS : undefined}
            orgType={getOrgType(deployTargetOrg)}
            onChange={setDeployOptions}
          />
        </GridCol>

        <GridCol size={12} sizeLarge={6} className="slds-p-left_medium">
          <DeploymentSummaryList
            heading="Deployment Summary"
            maxHeight="44vh"
            items={currentComponents.map((component) => {
              const willOverwrite = Boolean(getDeployToItem(component, direction));
              return {
                type: component.type,
                fullName: component.fullName,
                trailingContent: <Badge type={willOverwrite ? 'warning' : 'light'}>{willOverwrite ? 'Overwrite' : 'New'}</Badge>,
              };
            })}
          />
        </GridCol>
      </Grid>
    </Modal>
  );
};

export default OrgAlignmentDeployModal;
