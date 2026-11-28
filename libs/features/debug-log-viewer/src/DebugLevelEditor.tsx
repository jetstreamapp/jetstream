import { css } from '@emotion/react';
import { DEBUG_LEVEL_LOG_LEVELS } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DebugLevel, DebugLevelCategoryLevels, DebugLevelLogLevel, ListItem } from '@jetstream/types';
import { ComboboxWithItems, DisabledReasonButton, Input, ScopedNotification, Spinner } from '@jetstream/ui';
import { useOperationAccess } from '@jetstream/ui/app-state';
import isEqual from 'lodash/isEqual';
import { FunctionComponent, useId, useMemo, useState } from 'react';
import {
  DEBUG_LEVEL_CATEGORIES,
  DEBUG_LEVEL_PRESETS,
  DEFAULT_DEBUG_LEVEL_PRESET,
  getDebugLevelAnalysisWarning,
  getDebugLevelCategoryLevels,
  getDeveloperNameError,
} from './trace-flag.utils';
import { SaveDebugLevelInput } from './useTraceFlags';

const LOG_LEVEL_ITEMS: ListItem[] = DEBUG_LEVEL_LOG_LEVELS.map((level) => ({ id: level, label: level, value: level }));

export type DebugLevelEditorMode = 'create' | 'edit' | 'clone';

export interface DebugLevelEditorProps {
  mode: DebugLevelEditorMode;
  /** Record being edited or cloned, ignored when creating */
  debugLevel?: DebugLevel | null;
  /** Used to prevent creating a duplicate DeveloperName (case-insensitive, like Salesforce) */
  existingDeveloperNames: string[];
  /** Should throw on failure so the Salesforce error is shown in the editor */
  onSave: (input: SaveDebugLevelInput) => Promise<void>;
  onCancel: () => void;
}

function getInitialDeveloperName(mode: DebugLevelEditorMode, debugLevel?: DebugLevel | null) {
  if (mode === 'edit' && debugLevel) {
    return debugLevel.DeveloperName;
  }
  if (mode === 'clone' && debugLevel) {
    return `${debugLevel.DeveloperName}_Copy`.slice(0, 80);
  }
  return 'Jetstream_Analyzer';
}

function getInitialMasterLabel(mode: DebugLevelEditorMode, debugLevel?: DebugLevel | null) {
  if (mode === 'edit' && debugLevel) {
    return debugLevel.MasterLabel || debugLevel.DeveloperName;
  }
  if (mode === 'clone' && debugLevel) {
    return `${debugLevel.MasterLabel || debugLevel.DeveloperName} Copy`.slice(0, 80);
  }
  return 'Jetstream Analyzer';
}

const categoryGridCss = css`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
  gap: 0.5rem 1rem;
`;

export const DebugLevelEditor: FunctionComponent<DebugLevelEditorProps> = ({
  mode,
  debugLevel,
  existingDeveloperNames,
  onSave,
  onCancel,
}) => {
  const idPrefix = useId();
  const [developerName, setDeveloperName] = useState(() => getInitialDeveloperName(mode, debugLevel));
  const [masterLabel, setMasterLabel] = useState(() => getInitialMasterLabel(mode, debugLevel));
  const [levels, setLevels] = useState<DebugLevelCategoryLevels>(() =>
    mode !== 'create' && debugLevel ? getDebugLevelCategoryLevels(debugLevel) : { ...DEFAULT_DEBUG_LEVEL_PRESET.levels },
  );
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const writeAccess = useOperationAccess('records.write');
  const [saveError, setSaveError] = useState<string | null>(null);

  const developerNameError = useMemo(() => {
    const formatError = getDeveloperNameError(developerName);
    if (formatError) {
      return formatError;
    }
    const isUnchangedName = mode === 'edit' && debugLevel?.DeveloperName.toLowerCase() === developerName.toLowerCase();
    if (!isUnchangedName && existingDeveloperNames.some((name) => name.toLowerCase() === developerName.toLowerCase())) {
      return 'A debug level with this name already exists.';
    }
    return null;
  }, [debugLevel, developerName, existingDeveloperNames, mode]);

  const masterLabelError = masterLabel.trim() ? null : 'Label is required.';
  const analysisWarning = getDebugLevelAnalysisWarning(levels);
  const activePresetId = DEBUG_LEVEL_PRESETS.find((preset) => isEqual(preset.levels, levels))?.id;

  const title =
    mode === 'edit' ? `Edit ${debugLevel?.DeveloperName}` : mode === 'clone' ? `Clone ${debugLevel?.DeveloperName}` : 'New Debug Level';

  function handleLevelChange(category: keyof DebugLevelCategoryLevels, value: DebugLevelLogLevel) {
    setLevels((prevLevels) => ({ ...prevLevels, [category]: value }));
  }

  async function handleSave() {
    setIsDirty(true);
    if (developerNameError || masterLabelError) {
      return;
    }
    try {
      setSaving(true);
      setSaveError(null);
      await onSave({
        id: mode === 'edit' ? debugLevel?.Id : null,
        developerName,
        masterLabel: masterLabel.trim(),
        levels,
      });
    } catch (ex) {
      setSaveError(getErrorMessage(ex));
      setSaving(false);
    }
  }

  return (
    <section className="slds-box slds-box_x-small slds-theme_shade slds-is-relative" aria-labelledby={`${idPrefix}-title`}>
      {saving && <Spinner size="small" />}
      <h3 id={`${idPrefix}-title`} className="slds-text-heading_small slds-m-bottom_x-small">
        {title}
      </h3>

      {saveError && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {saveError}
        </ScopedNotification>
      )}

      <div className="slds-grid slds-gutters_x-small slds-wrap">
        <div className="slds-col slds-size_1-of-1 slds-medium-size_1-of-2">
          <Input
            label="Name"
            isRequired
            hasError={isDirty && !!developerNameError}
            errorMessage={developerNameError}
            errorMessageId={`${idPrefix}-developer-name-error`}
            labelHelp="Can only contain letters, numbers, and underscores. Must begin with a letter, cannot end with an underscore, and cannot contain two consecutive underscores."
          >
            <input
              id={`${idPrefix}-developer-name`}
              className="slds-input"
              value={developerName}
              maxLength={80}
              disabled={saving}
              onChange={(event) => {
                setIsDirty(true);
                setDeveloperName(event.target.value);
              }}
            />
          </Input>
        </div>
        <div className="slds-col slds-size_1-of-1 slds-medium-size_1-of-2">
          <Input
            label="Label"
            isRequired
            hasError={isDirty && !!masterLabelError}
            errorMessage={masterLabelError}
            errorMessageId={`${idPrefix}-master-label-error`}
          >
            <input
              id={`${idPrefix}-master-label`}
              className="slds-input"
              value={masterLabel}
              maxLength={80}
              disabled={saving}
              onChange={(event) => {
                setIsDirty(true);
                setMasterLabel(event.target.value);
              }}
            />
          </Input>
        </div>
      </div>

      <fieldset className="slds-form-element slds-m-top_small">
        <legend className="slds-form-element__legend slds-form-element__label">Presets</legend>
        <div className="slds-button-group" role="group">
          {DEBUG_LEVEL_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={activePresetId === preset.id ? 'slds-button slds-button_brand' : 'slds-button slds-button_neutral'}
              aria-pressed={activePresetId === preset.id}
              title={preset.description}
              disabled={saving}
              onClick={() => setLevels({ ...preset.levels })}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset className="slds-form-element slds-m-top_small">
        <legend className="slds-form-element__legend slds-form-element__label">Log levels</legend>
        <div css={categoryGridCss}>
          {DEBUG_LEVEL_CATEGORIES.map(({ category, label }) => (
            <ComboboxWithItems
              key={category}
              comboboxProps={{ label, disabled: saving, usePortal: true, itemLength: 10 }}
              items={LOG_LEVEL_ITEMS}
              selectedItemId={levels[category]}
              onSelected={(item) => handleLevelChange(category, item.value as DebugLevelLogLevel)}
            />
          ))}
        </div>
      </fieldset>

      {analysisWarning && (
        <ScopedNotification theme="warning" className="slds-m-top_small">
          {analysisWarning}
        </ScopedNotification>
      )}

      <div className="slds-m-top_small slds-text-align_right">
        <button type="button" className="slds-button slds-button_neutral" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
        <DisabledReasonButton
          className="slds-button slds-button_brand"
          tooltipClassName="slds-m-left_x-small"
          disabled={saving || !writeAccess.allowed}
          disabledReason={writeAccess.deniedReason}
          onClick={handleSave}
        >
          {mode === 'edit' ? 'Save Debug Level' : 'Create Debug Level'}
        </DisabledReasonButton>
      </div>
    </section>
  );
};

export default DebugLevelEditor;
