import type { AccessTargetOption } from '@jetstream/feature/analysis-shared';
import { NOOP } from '@jetstream/shared/utils';
import type { DescribeGlobalSObjectResult, ListItem, SalesforceOrgUi } from '@jetstream/types';
import { ComboboxWithItems, ComboboxWithItemsVirtual, SobjectCombobox, SobjectFieldCombobox } from '@jetstream/ui';
import { FunctionComponent, useMemo } from 'react';
import {
  isOptionQuestionType,
  isQuestionType,
  OPTION_TYPE_LABELS,
  OPTION_TYPE_PHRASES,
  QUESTION_TYPE_ITEMS,
  TargetSelection,
} from './access-explainer-ui.utils';
import { useAccessTargetOptions } from './useAccessTargetOptions';

const NON_PERMISSIONABLE_OBJECT_SUFFIXES = ['History', 'Share', 'Tag', 'Feed', 'ChangeEvent'];

/** Objects that can carry object permissions; history, share, tag, feed and change event objects never do */
function filterPermissionableSobjects({ name, createable, updateable, queryable }: DescribeGlobalSObjectResult): boolean {
  if (NON_PERMISSIONABLE_OBJECT_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    return false;
  }
  return createable || updateable || queryable;
}

function optionToListItem(option: AccessTargetOption): ListItem<string, AccessTargetOption> {
  return {
    id: option.id,
    value: option.id,
    label: option.label,
    secondaryLabel: option.apiName === option.label ? null : option.apiName,
    secondaryLabelOnNewLine: true,
    meta: option,
  };
}

export interface AccessExplainerTargetPickerProps {
  selectedOrg: SalesforceOrgUi;
  selection: TargetSelection;
  onChange: (selection: TargetSelection) => void;
}

/** "Access to" type picker plus the pickers that type needs, all populated from the org */
export const AccessExplainerTargetPicker: FunctionComponent<AccessExplainerTargetPickerProps> = ({ selectedOrg, selection, onChange }) => {
  const { type, sobject, field, optionByType } = selection;
  const { options, loading, errorMessage } = useAccessTargetOptions(selectedOrg, type);
  const optionItems = useMemo(() => options.map(optionToListItem), [options]);

  return (
    <>
      <ComboboxWithItems
        comboboxProps={{ label: 'Access to', isRequired: true, itemLength: 10 }}
        items={QUESTION_TYPE_ITEMS}
        selectedItemId={type}
        onSelected={({ value }) => isQuestionType(value) && onChange({ ...selection, type: value })}
      />
      {(type === 'object' || type === 'field') && (
        <SobjectCombobox
          label="Object"
          isRequired
          selectedOrg={selectedOrg}
          selectedSObject={sobject}
          filterFn={filterPermissionableSobjects}
          onSelectedSObject={(selectedSObject) => onChange({ ...selection, sobject: selectedSObject, field: null })}
        />
      )}
      {type === 'field' && sobject && (
        <SobjectFieldCombobox
          key={sobject.name}
          label="Field"
          isRequired
          selectedOrg={selectedOrg}
          selectedSObject={sobject.name}
          selectedField={field}
          onSelectField={(selectedField) => onChange({ ...selection, field: selectedField })}
        />
      )}
      {type === 'field' && !sobject && (
        <ComboboxWithItems
          comboboxProps={{ label: 'Field', isRequired: true, disabled: true, placeholder: 'Choose an object first' }}
          items={[]}
          onSelected={NOOP}
        />
      )}
      {isOptionQuestionType(type) && (
        <ComboboxWithItemsVirtual
          comboboxProps={{
            label: OPTION_TYPE_LABELS[type],
            isRequired: true,
            loading,
            itemLength: 10,
            placeholder: `Select ${OPTION_TYPE_PHRASES[type]}`,
            noItemsPlaceholder: 'None found in this org',
            hasError: !!errorMessage,
            errorMessage,
          }}
          items={optionItems}
          selectedItemId={optionByType[type]?.id}
          onSelected={(item) => onChange({ ...selection, optionByType: { ...optionByType, [type]: item.meta } })}
        />
      )}
    </>
  );
};
