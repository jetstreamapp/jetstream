import type { ObjectSettings, ParentNote, ScopeSuggestion } from '@jetstream/data-migration-engine';
import { Checkbox, ComboboxWithItems } from '@jetstream/ui';
import { WRITE_MODE_ITEMS } from './migration-ui-utils';

/** Actions that insert what is missing, which a required parent is selected for. A recipe can have set another one. */
const PARENT_ACTIONS = ['create', 'insertIfAbsent', 'upsert'];

/** What is shown with a suggestion, for as far as it is known */
export interface SuggestionDetails {
  /** Null when the records are not being counted */
  size: string | null;
  countFailed: boolean;
  /** What happens to the records of a required parent that is selected */
  consequence: string | null;
  /** Only for a parent that is selected for no other reason. Null while no action is chosen. */
  action?: ObjectSettings['writeMode'] | null;
}

interface MigrationScopeSuggestionsProps {
  /** The object the suggestions belong to */
  label: string;
  suggestions: ScopeSuggestion[];
  targetLabel: string;
  getObjectLabel: (sobject: string) => string;
  /** Required parents that cannot be suggested */
  notes: ParentNote[];
  getDetails: (suggestion: ScopeSuggestion) => SuggestionDetails;
  onCountAgain: (suggestion: ScopeSuggestion) => void;
  onActionChange: (sobject: string, action: ObjectSettings['writeMode']) => void;
  onChange: (suggestion: ScopeSuggestion, isSelected: boolean) => void;
}

/** The parents an object requires and the children usually copied with it. Every other object is in the pickers. */
export const MigrationScopeSuggestions = ({
  label,
  suggestions,
  targetLabel,
  getObjectLabel,
  notes,
  getDetails,
  onCountAgain,
  onActionChange,
  onChange,
}: MigrationScopeSuggestionsProps) => {
  function getLabel({ sobject, field, isRequired, kind }: ScopeSuggestion) {
    const objectLabel = getObjectLabel(sobject);
    const isRepeated = suggestions.filter((other) => other.kind === kind && other.sobject === sobject).length > 1;
    return `${objectLabel}${isRepeated ? ` (${field})` : ''}${isRequired ? ', required' : ''}`;
  }

  function getConsequence({ sobject, isRequired, isSelected }: ScopeSuggestion, { consequence }: SuggestionDetails) {
    return isRequired && !isSelected
      ? `Required, but not selected. Existing ${getObjectLabel(sobject)} records in ${targetLabel} are used instead, and ${label} records without a match fail.`
      : consequence;
  }

  function describeNote({ field, objects, reason }: ParentNote) {
    const existing = `Existing records in ${targetLabel} are used, and ${label} records without a match fail.`;
    if (reason) {
      return `${label} records need ${field}, which cannot be copied: ${reason}. ${existing}`;
    }
    const names = objects.slice(0, 3).map(getObjectLabel).join(' or ');
    return `${label} records need ${field} (${names}${objects.length > 3 ? ', and others' : ''}). Add the parent they use below. ${existing}`;
  }

  return (
    <>
      {suggestions.length > 0 && (
        <fieldset className="slds-form-element slds-m-top_small" data-testid="migration-scope-suggestions">
          <legend className="slds-form-element__legend slds-form-element__label">Suggested with {label}</legend>
          <ul className="slds-grid slds-wrap slds-gutters_x-small">
            {suggestions.map((suggestion) => {
              const details = getDetails(suggestion);
              const consequence = getConsequence(suggestion, details);
              const objectLabel = getObjectLabel(suggestion.sobject);
              return (
                <li
                  key={suggestion.id}
                  className="slds-col slds-size_1-of-1 slds-medium-size_1-of-2 slds-large-size_1-of-3"
                  title={suggestion.kind === 'child' ? `${suggestion.sobject}.${suggestion.field}` : suggestion.label}
                >
                  <Checkbox
                    id={`${suggestion.id}-suggestion`}
                    label={getLabel(suggestion)}
                    checked={suggestion.isSelected}
                    helpText={
                      <>
                        <span className="slds-text-color_weak">{details.size ?? 'Not counted'}</span>
                        {suggestion.isElsewhere && <span className="slds-show slds-text-color_weak">Also selected elsewhere</span>}
                        {consequence && <span className="slds-show">{consequence}</span>}
                      </>
                    }
                    onChange={(isSelected) => onChange(suggestion, isSelected)}
                  />
                  {details.countFailed && (
                    <button className="slds-button" aria-label={`Count ${objectLabel} again`} onClick={() => onCountAgain(suggestion)}>
                      Try again
                    </button>
                  )}
                  {details.action !== undefined && (
                    <ComboboxWithItems
                      comboboxProps={{
                        label: `Action for ${objectLabel}`,
                        placeholder: 'Select an action',
                        itemLength: 5,
                        usePortal: true,
                      }}
                      items={WRITE_MODE_ITEMS.filter(({ id }) => PARENT_ACTIONS.includes(id) || id === details.action)}
                      selectedItemId={details.action}
                      onSelected={(item) => item && onActionChange(suggestion.sobject, item.id as ObjectSettings['writeMode'])}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </fieldset>
      )}
      {notes.length > 0 && (
        <div className="slds-text-color_weak slds-m-top_x-small" data-testid="migration-parent-notes">
          {notes.map((note) => (
            <p key={note.field}>{describeNote(note)}</p>
          ))}
        </div>
      )}
    </>
  );
};
