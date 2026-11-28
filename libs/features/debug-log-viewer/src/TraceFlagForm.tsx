import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { MAX_TRACE_FLAG_DURATION_MINUTES, resolveTraceFlagLogType } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DebugLevel, ListItem, SalesforceOrgUi, TraceFlagLogType, TraceFlagRecord } from '@jetstream/types';
import { ComboboxWithItemsTypeAhead, Icon, ScopedNotification, Select, Spinner } from '@jetstream/ui';
import { FunctionComponent, useCallback, useId, useMemo, useRef, useState } from 'react';
import { DebugLevelEditor } from './DebugLevelEditor';
import {
  DEFAULT_DURATION_MINUTES,
  DURATION_PRESETS,
  getDebugLevelAnalysisWarning,
  getDebugLevelSummary,
  getTraceFlagLogTypeLabel,
} from './trace-flag.utils';
import { getAutomatedProcessUser, searchActiveUsers, TraceFlagUser, UseTraceFlagsResult } from './useTraceFlags';

export interface TraceFlagSavedInfo {
  tracedEntityId: string;
  tracedEntityName: string;
  isCurrentUser: boolean;
  durationMinutes: number;
}

type TracedUserSource = 'ME' | 'AUTOMATED_PROCESS' | 'USER';

interface TracedUser {
  id: string;
  name: string;
  source: TracedUserSource;
}

export interface TraceFlagFormProps {
  org: SalesforceOrgUi;
  /** Trace flag being edited, omit to add a new one */
  traceFlag?: TraceFlagRecord | null;
  traceFlags: TraceFlagRecord[];
  debugLevels: DebugLevel[];
  saveTraceFlag: UseTraceFlagsResult['saveTraceFlag'];
  saveDebugLevel: UseTraceFlagsResult['saveDebugLevel'];
  onSaved: (info: TraceFlagSavedInfo) => void;
  onCancel: () => void;
}

/** Prefer a level built for the analyzer, then the Developer Console default, then whatever exists */
function getDefaultDebugLevelId(debugLevels: DebugLevel[]) {
  const preferredLevel =
    debugLevels.find(({ DeveloperName }) => DeveloperName.toLowerCase().includes('jetstream')) ||
    debugLevels.find(({ DeveloperName }) => DeveloperName.toLowerCase() === 'sfdc_devconsole') ||
    debugLevels[0];
  return preferredLevel?.Id ?? '';
}

function getUserListItem({ Id, Name, Username, Profile }: TraceFlagUser): ListItem {
  return {
    id: Id,
    label: Name,
    value: Id,
    secondaryLabel: Profile?.Name ? `${Username} • ${Profile.Name}` : Username,
    secondaryLabelOnNewLine: true,
  };
}

const chipRowCss = css`
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.5rem;
`;

export const TraceFlagForm: FunctionComponent<TraceFlagFormProps> = ({
  org,
  traceFlag,
  traceFlags,
  debugLevels,
  saveTraceFlag,
  saveDebugLevel,
  onSaved,
  onCancel,
}) => {
  const idPrefix = useId();
  const isEditing = !!traceFlag;
  const automatedProcessUserRef = useRef<TraceFlagUser | null>(null);

  const [tracedUser, setTracedUser] = useState<TracedUser | null>(() => {
    if (traceFlag) {
      return {
        id: traceFlag.TracedEntityId,
        name: traceFlag.TracedEntity?.Name || traceFlag.TracedEntityId,
        source: traceFlag.TracedEntityId === org.userId ? 'ME' : 'USER',
      };
    }
    return { id: org.userId, name: org.displayName || org.username, source: 'ME' };
  });
  const [userSearchItems, setUserSearchItems] = useState<ListItem[]>([]);
  const [loadingAutomatedProcess, setLoadingAutomatedProcess] = useState(false);
  const [debugLevelId, setDebugLevelId] = useState(() => traceFlag?.DebugLevelId || getDefaultDebugLevelId(debugLevels));
  const [durationMinutes, setDurationMinutes] = useState(DEFAULT_DURATION_MINUTES);
  const [showDebugLevelEditor, setShowDebugLevelEditor] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // A newly created debug level may not be in the list yet if the selected id was set before a refresh
  const selectedDebugLevel = debugLevels.find(({ Id }) => Id === debugLevelId);
  const effectiveDebugLevelId = selectedDebugLevel ? debugLevelId : getDefaultDebugLevelId(debugLevels);
  const effectiveDebugLevel = selectedDebugLevel || debugLevels.find(({ Id }) => Id === effectiveDebugLevelId);

  const isCurrentUser = tracedUser?.id === org.userId;
  const logType: TraceFlagLogType | null = tracedUser
    ? resolveTraceFlagLogType(org, tracedUser.id, traceFlag?.LogType === 'USER_DEBUG' ? 'USER_DEBUG' : undefined)
    : null;

  const existingTraceFlag = useMemo(() => {
    if (traceFlag || !tracedUser || !logType) {
      return null;
    }
    return traceFlags.find(({ TracedEntityId, LogType }) => TracedEntityId === tracedUser.id && LogType === logType) || null;
  }, [logType, traceFlag, traceFlags, tracedUser]);

  // Keep the selected user in the list so the typeahead can still show its label after a new search
  const typeaheadItems = useMemo(() => {
    if (tracedUser?.source === 'USER' && !userSearchItems.some(({ id }) => id === tracedUser.id)) {
      return [{ id: tracedUser.id, label: tracedUser.name, value: tracedUser.id }, ...userSearchItems];
    }
    return userSearchItems;
  }, [tracedUser, userSearchItems]);

  const handleUserSearch = useCallback(
    async (searchTerm: string) => {
      try {
        const users = await searchActiveUsers(org, searchTerm);
        setUserSearchItems(users.map(getUserListItem));
      } catch (ex) {
        logger.warn('[TRACE FLAGS][USER SEARCH ERROR]', ex);
        setUserSearchItems([]);
      }
    },
    [org],
  );

  async function handleSelectAutomatedProcess() {
    try {
      setErrorMessage(null);
      if (!automatedProcessUserRef.current) {
        setLoadingAutomatedProcess(true);
        automatedProcessUserRef.current = await getAutomatedProcessUser(org);
      }
      const automatedProcessUser = automatedProcessUserRef.current;
      if (!automatedProcessUser) {
        setErrorMessage('The Automated Process user could not be found in this org.');
        return;
      }
      setTracedUser({ id: automatedProcessUser.Id, name: automatedProcessUser.Name, source: 'AUTOMATED_PROCESS' });
    } catch (ex) {
      setErrorMessage(getErrorMessage(ex));
    } finally {
      setLoadingAutomatedProcess(false);
    }
  }

  async function handleSave() {
    if (!tracedUser || !effectiveDebugLevelId) {
      return;
    }
    try {
      setSaving(true);
      setErrorMessage(null);
      await saveTraceFlag({
        tracedEntityId: tracedUser.id,
        logType: logType ?? undefined,
        debugLevelId: effectiveDebugLevelId,
        durationMinutes,
        existingTraceFlagId: traceFlag?.Id ?? existingTraceFlag?.Id,
      });
      onSaved({ tracedEntityId: tracedUser.id, tracedEntityName: tracedUser.name, isCurrentUser, durationMinutes });
    } catch (ex) {
      setErrorMessage(getErrorMessage(ex));
      setSaving(false);
    }
  }

  const analysisWarning = effectiveDebugLevel ? getDebugLevelAnalysisWarning(effectiveDebugLevel) : null;
  const canSave = !!tracedUser && !!effectiveDebugLevelId && !saving && !showDebugLevelEditor;

  return (
    <section className="slds-box slds-m-bottom_small slds-is-relative" aria-labelledby={`${idPrefix}-title`}>
      {saving && <Spinner size="small" />}
      <h3 id={`${idPrefix}-title`} className="slds-text-heading_small slds-m-bottom_x-small">
        {isEditing ? `Edit Trace Flag for ${tracedUser?.name}` : 'Add Trace Flag'}
      </h3>

      {errorMessage && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {errorMessage}
        </ScopedNotification>
      )}

      {/* Who to trace */}
      <fieldset className="slds-form-element">
        <legend className="slds-form-element__legend slds-form-element__label">Who to trace</legend>
        {isEditing ? (
          <p>
            {tracedUser?.name}
            {isCurrentUser && ' (Me)'}
          </p>
        ) : (
          <div css={chipRowCss}>
            <div className="slds-button-group" role="group" aria-label="Quick picks">
              <button
                type="button"
                className={tracedUser?.source === 'ME' ? 'slds-button slds-button_brand' : 'slds-button slds-button_neutral'}
                aria-pressed={tracedUser?.source === 'ME'}
                disabled={saving}
                onClick={() => setTracedUser({ id: org.userId, name: org.displayName || org.username, source: 'ME' })}
              >
                Me
              </button>
              <button
                type="button"
                className={tracedUser?.source === 'AUTOMATED_PROCESS' ? 'slds-button slds-button_brand' : 'slds-button slds-button_neutral'}
                aria-pressed={tracedUser?.source === 'AUTOMATED_PROCESS'}
                disabled={saving || loadingAutomatedProcess}
                title="Traces platform event triggers, scheduled flows and other automation that runs as the Automated Process user"
                onClick={handleSelectAutomatedProcess}
              >
                Automated Process
              </button>
            </div>
            <div
              className="slds-grow"
              css={css`
                min-width: 16rem;
                max-width: 28rem;
              `}
            >
              <ComboboxWithItemsTypeAhead
                comboboxProps={{
                  label: 'Pick a user',
                  hideLabel: true,
                  placeholder: 'Pick a user...',
                  disabled: saving,
                  usePortal: true,
                }}
                items={typeaheadItems}
                selectedItemId={tracedUser?.source === 'USER' ? tracedUser.id : null}
                onSearch={handleUserSearch}
                onSelected={(item) => {
                  if (item) {
                    setTracedUser({ id: item.id, name: item.label, source: item.id === org.userId ? 'ME' : 'USER' });
                  } else {
                    setTracedUser(null);
                  }
                }}
              />
            </div>
          </div>
        )}
        {tracedUser && logType && (
          <div className="slds-form-element__help slds-text-color_weak">
            Logs will be captured as <strong>{getTraceFlagLogTypeLabel(logType)}</strong>
            {!isCurrentUser && ' (required when tracing another user)'}.
            {existingTraceFlag && ' The existing trace flag for this user will be updated.'}
          </div>
        )}
      </fieldset>

      {/* Debug level */}
      <div className="slds-m-top_small">
        {showDebugLevelEditor ? (
          <DebugLevelEditor
            mode="create"
            existingDeveloperNames={debugLevels.map(({ DeveloperName }) => DeveloperName)}
            onSave={async (input) => {
              const newDebugLevelId = await saveDebugLevel(input);
              setDebugLevelId(newDebugLevelId);
              setShowDebugLevelEditor(false);
            }}
            onCancel={() => setShowDebugLevelEditor(false)}
          />
        ) : (
          <>
            <div css={chipRowCss}>
              <div
                className="slds-grow"
                css={css`
                  max-width: 28rem;
                `}
              >
                <Select id={`${idPrefix}-debug-level`} label="Debug Level" isRequired>
                  <select
                    id={`${idPrefix}-debug-level`}
                    className="slds-select"
                    value={effectiveDebugLevelId}
                    disabled={saving || !debugLevels.length}
                    onChange={(event) => setDebugLevelId(event.target.value)}
                  >
                    {!debugLevels.length && <option value="">No debug levels exist</option>}
                    {debugLevels.map(({ Id, DeveloperName }) => (
                      <option key={Id} value={Id}>
                        {DeveloperName}
                      </option>
                    ))}
                  </select>
                </Select>
              </div>
              <button
                type="button"
                className="slds-button slds-button_neutral"
                disabled={saving}
                onClick={() => setShowDebugLevelEditor(true)}
              >
                <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
                Create Debug Level
              </button>
            </div>
            {effectiveDebugLevel && (
              <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">{getDebugLevelSummary(effectiveDebugLevel)}</p>
            )}
            {analysisWarning && (
              <ScopedNotification theme="warning" className="slds-m-top_x-small">
                {analysisWarning}
              </ScopedNotification>
            )}
          </>
        )}
      </div>

      {/* Duration */}
      <fieldset className="slds-form-element slds-m-top_small">
        <legend className="slds-form-element__legend slds-form-element__label">Duration</legend>
        <div className="slds-button-group" role="group">
          {DURATION_PRESETS.map(({ label, minutes }) => (
            <button
              key={minutes}
              type="button"
              className={durationMinutes === minutes ? 'slds-button slds-button_brand' : 'slds-button slds-button_neutral'}
              aria-pressed={durationMinutes === minutes}
              disabled={saving}
              onClick={() => setDurationMinutes(minutes)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="slds-form-element__help slds-text-color_weak">
          Salesforce limits trace flags to a maximum of {MAX_TRACE_FLAG_DURATION_MINUTES / 60} hours. The trace flag starts now.
        </div>
      </fieldset>

      <div className="slds-m-top_small slds-text-align_right">
        <button type="button" className="slds-button slds-button_neutral" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="slds-button slds-button_brand" disabled={!canSave} onClick={handleSave}>
          {isEditing ? 'Save Trace Flag' : 'Enable Trace Flag'}
        </button>
      </div>
    </section>
  );
};

export default TraceFlagForm;
