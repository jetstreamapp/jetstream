import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { MAX_TRACE_FLAG_DURATION_MINUTES, resolveTraceFlagLogType } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DebugLevel, ListItem, SalesforceOrgUi, TraceFlagLogType, TraceFlagRecord } from '@jetstream/types';
import { ComboboxWithItems, ComboboxWithItemsTypeAhead, DisabledReasonButton, Icon, ScopedNotification, Spinner } from '@jetstream/ui';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { FunctionComponent, useCallback, useId, useMemo, useState } from 'react';
import { DebugLevelEditor } from './DebugLevelEditor';
import { DebugLevelSummary } from './DebugLevelSummary';
import { DEFAULT_DURATION_MINUTES, DURATION_PRESETS, getDebugLevelAnalysisWarning } from './trace-flag.utils';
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
}

const SOURCE_OPTIONS: { source: TracedUserSource; label: string; title?: string }[] = [
  { source: 'ME', label: 'Me' },
  {
    source: 'AUTOMATED_PROCESS',
    label: 'Automated Process',
    title: 'Traces platform event triggers, scheduled flows and other automation that runs as the Automated Process user',
  },
  { source: 'USER', label: 'Another User' },
];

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
  const [source, setSource] = useState<TracedUserSource>(() => (!traceFlag || traceFlag.TracedEntityId === org.userId ? 'ME' : 'USER'));
  /** User chosen in the search combobox, only used when `source` is USER */
  const [pickedUser, setPickedUser] = useState<TracedUser | null>(() =>
    traceFlag && traceFlag.TracedEntityId !== org.userId
      ? { id: traceFlag.TracedEntityId, name: traceFlag.TracedEntity?.Name || traceFlag.TracedEntityId }
      : null,
  );
  const [automatedProcessUser, setAutomatedProcessUser] = useState<TracedUser | null>(null);
  const [userSearchItems, setUserSearchItems] = useState<ListItem[]>([]);
  const [loadingAutomatedProcess, setLoadingAutomatedProcess] = useState(false);
  const [debugLevelId, setDebugLevelId] = useState(() => traceFlag?.DebugLevelId || getDefaultDebugLevelId(debugLevels));
  const [durationMinutes, setDurationMinutes] = useState(DEFAULT_DURATION_MINUTES);
  const [showDebugLevelEditor, setShowDebugLevelEditor] = useState(false);
  const [saving, setSaving] = useState(false);
  const writeAccess = useOperationAccess('records.write');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // A newly created debug level may not be in the list yet if the selected id was set before a refresh
  const selectedDebugLevel = debugLevels.find(({ Id }) => Id === debugLevelId);
  const effectiveDebugLevelId = selectedDebugLevel ? debugLevelId : getDefaultDebugLevelId(debugLevels);
  const effectiveDebugLevel = selectedDebugLevel || debugLevels.find(({ Id }) => Id === effectiveDebugLevelId);

  const tracedUser = useMemo((): TracedUser | null => {
    if (source === 'ME') {
      return { id: org.userId, name: org.displayName || org.username };
    }
    return source === 'AUTOMATED_PROCESS' ? automatedProcessUser : pickedUser;
  }, [automatedProcessUser, org.displayName, org.userId, org.username, pickedUser, source]);
  const isCurrentUser = tracedUser?.id === org.userId;
  const logType: TraceFlagLogType | null = tracedUser ? resolveTraceFlagLogType(org, tracedUser.id, traceFlag?.LogType) : null;

  const existingTraceFlag = useMemo(() => {
    if (traceFlag || !tracedUser || !logType) {
      return null;
    }
    return traceFlags.find(({ TracedEntityId, LogType }) => TracedEntityId === tracedUser.id && LogType === logType) || null;
  }, [logType, traceFlag, traceFlags, tracedUser]);

  // Keep the selected user in the list so the typeahead can still show its label after a new search
  const typeaheadItems = useMemo(() => {
    if (pickedUser && !userSearchItems.some(({ id }) => id === pickedUser.id)) {
      return [{ id: pickedUser.id, label: pickedUser.name, value: pickedUser.id }, ...userSearchItems];
    }
    return userSearchItems;
  }, [pickedUser, userSearchItems]);

  const debugLevelItems = useMemo<ListItem[]>(
    () => debugLevels.map(({ Id, DeveloperName }) => ({ id: Id, label: DeveloperName, value: Id })),
    [debugLevels],
  );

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
    setErrorMessage(null);
    setSource('AUTOMATED_PROCESS');
    if (automatedProcessUser) {
      return;
    }
    try {
      setLoadingAutomatedProcess(true);
      const user = await getAutomatedProcessUser(org);
      if (!user) {
        setErrorMessage('The Automated Process user could not be found in this org.');
        return;
      }
      setAutomatedProcessUser({ id: user.Id, name: user.Name });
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
            <div className="slds-button-group" role="group" aria-label="Who to trace">
              {SOURCE_OPTIONS.map((option) => (
                <button
                  key={option.source}
                  type="button"
                  className={source === option.source ? 'slds-button slds-button_brand' : 'slds-button slds-button_neutral'}
                  aria-pressed={source === option.source}
                  title={option.title}
                  disabled={saving || (option.source === 'AUTOMATED_PROCESS' && loadingAutomatedProcess)}
                  onClick={() => {
                    if (option.source === 'AUTOMATED_PROCESS') {
                      handleSelectAutomatedProcess();
                    } else {
                      setErrorMessage(null);
                      setSource(option.source);
                    }
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {source === 'USER' && (
              <div
                className="slds-grow"
                css={css`
                  min-width: 16rem;
                  max-width: 28rem;
                `}
              >
                <ComboboxWithItemsTypeAhead
                  comboboxProps={{
                    label: 'User',
                    hideLabel: true,
                    placeholder: 'Search users...',
                    disabled: saving,
                    usePortal: true,
                  }}
                  items={typeaheadItems}
                  selectedItemId={pickedUser?.id ?? null}
                  onSearch={handleUserSearch}
                  onSelected={(item) => setPickedUser(item ? { id: item.id, name: item.label } : null)}
                />
              </div>
            )}
          </div>
        )}
        {existingTraceFlag && (
          <div className="slds-form-element__help slds-text-color_weak">The existing trace flag for this user will be updated.</div>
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
                <ComboboxWithItems
                  comboboxProps={{
                    label: 'Debug Level',
                    isRequired: true,
                    placeholder: debugLevels.length ? 'Select a debug level' : 'No debug levels exist',
                    disabled: saving || !debugLevels.length,
                    usePortal: true,
                  }}
                  items={debugLevelItems}
                  selectedItemId={effectiveDebugLevelId || null}
                  onSelected={(item) => setDebugLevelId(item.id)}
                />
              </div>
              <DisabledReasonButton
                className="slds-button slds-button_neutral"
                disabled={saving || !writeAccess.allowed}
                disabledReason={writeAccess.deniedReason}
                onClick={() => setShowDebugLevelEditor(true)}
              >
                <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
                Create Debug Level
              </DisabledReasonButton>
            </div>
            {effectiveDebugLevel && (
              <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
                <DebugLevelSummary debugLevel={effectiveDebugLevel} />
              </p>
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
          Salesforce limits trace flags to a maximum of {MAX_TRACE_FLAG_DURATION_MINUTES / 60} hours.
        </div>
      </fieldset>

      <div className="slds-m-top_small slds-text-align_right">
        <button type="button" className="slds-button slds-button_neutral" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
        <DisabledReasonButton
          className="slds-button slds-button_brand"
          tooltipClassName="slds-m-left_x-small"
          disabled={!canSave || !writeAccess.allowed}
          disabledReason={writeAccess.deniedReason}
          onClick={handleSave}
        >
          {isEditing ? 'Save Trace Flag' : 'Enable Trace Flag'}
        </DisabledReasonButton>
      </div>
    </section>
  );
};

export default TraceFlagForm;
