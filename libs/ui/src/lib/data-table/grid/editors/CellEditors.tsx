/* eslint-disable @typescript-eslint/no-explicit-any */
import { ListItem, SalesforceOrgUi } from '@jetstream/types';
import { formatISO } from 'date-fns/formatISO';
import { isSameDay } from 'date-fns/isSameDay';
import { isValid as isValidDate } from 'date-fns/isValid';
import { parseISO } from 'date-fns/parseISO';
import isString from 'lodash/isString';
import { useContext, useEffect, useRef, useState } from 'react';
import ComboboxWithItems from '../../../form/combobox/ComboboxWithItems';
import { RecordLookupCombobox } from '../../../form/combobox/RecordLookupCombobox';
import DatePicker from '../../../form/date/DatePicker';
import Input from '../../../form/input/Input';
import Picklist from '../../../form/picklist/Picklist';
import Textarea from '../../../form/textarea/Textarea';
import { GridGenericContext } from '../grid-context';
import { DataTableEditorProps } from '../grid-types';

/**
 * Inline cell editors, ported to the new `DataTableEditorProps` contract. Each returns just the edit
 * control — the popover chrome + positioning is provided by EditorHost (floating-ui anchored to the
 * live cell), replacing the legacy `aria-rowindex`/`aria-colindex` DOM-query positioning.
 */

function autoFocusAndSelect(input: HTMLInputElement | HTMLTextAreaElement | null) {
  input?.focus();
  input?.select();
}

function withTouched<TRow>(row: TRow, columnKey: string): Set<string> {
  const touched = new Set<string>((row as any)._touchedColumns || []);
  touched.add(columnKey);
  return touched;
}

function editLabel(column: { name: unknown; key: string }): string {
  return `Edit ${isString(column.name) ? column.name : column.key}`;
}

export function EditorText<TRow extends object>(props: DataTableEditorProps<TRow>) {
  const { row, column, onRowChange, onClose } = props;
  const value = (row as any)[column.key] as string | number | null | undefined;
  // An <input> strips line breaks. Decided once so that the control is not swapped out while the user is typing
  const [hasLineBreaks] = useState(() => isString(value) && /[\r\n]/.test(value));

  if (hasLineBreaks) {
    return <EditorTextarea {...props} />;
  }

  return (
    <Input id={`edit-${column.key}`} hideLabel label={editLabel(column)}>
      <input
        id={`edit-${column.key}`}
        className="slds-input"
        ref={autoFocusAndSelect}
        autoFocus
        value={value ?? ''}
        onChange={(event) => onRowChange({ ...row, [column.key]: event.target.value, _touchedColumns: withTouched(row, column.key) })}
        onBlur={() => onClose(true, true)}
      />
    </Input>
  );
}

/** Enter commits like it does in every other cell, EditorHost lets Shift+Enter through to add a line break */
export function EditorTextarea<TRow extends object>({ row, column, onRowChange, onClose }: DataTableEditorProps<TRow>) {
  return (
    <Textarea id={`edit-${column.key}`} hideLabel label={editLabel(column)} helpText="Shift + Enter adds a line break">
      <textarea
        id={`edit-${column.key}`}
        className="slds-textarea"
        ref={autoFocusAndSelect}
        autoFocus
        rows={4}
        value={((row as any)[column.key] as string) ?? ''}
        onChange={(event) => onRowChange({ ...row, [column.key]: event.target.value, _touchedColumns: withTouched(row, column.key) })}
        onBlur={() => onClose(true, true)}
      />
    </Textarea>
  );
}

export function EditorBoolean<TRow extends object>({ row, column, onRowChange, onClose }: DataTableEditorProps<TRow>) {
  const value = ((row as any)[column.key] as boolean) || false;
  const id = `edit-${column.key}-checkbox`;
  return (
    <div className="slds-form-element slds-align_absolute-center slds-m-top_x-small">
      <label className="slds-form-element__label slds-assistive-text" htmlFor={id}>
        {editLabel(column)}
      </label>
      <div className="slds-form-element__control">
        <div className="slds-checkbox slds-checkbox_standalone">
          <input
            id={id}
            type="checkbox"
            checked={value}
            autoFocus
            onChange={(event) => onRowChange({ ...row, [column.key]: event.target.checked, _touchedColumns: withTouched(row, column.key) })}
            onBlur={() => onClose(true, true)}
          />
          <span className="slds-checkbox_faux"></span>
        </div>
      </div>
    </div>
  );
}

function formatDateValue(date: Date): string {
  return formatISO(date, { representation: 'date' });
}

/** The picker only selects a day, so the time of day already in the cell is carried over to the new day */
function formatDateTimeValue(date: Date, originalValue: string | null): string {
  const originalDate = originalValue ? parseISO(originalValue) : null;
  if (!originalValue || !originalDate || !isValidDate(originalDate)) {
    return formatISO(date);
  }
  if (isSameDay(date, originalDate)) {
    return originalValue;
  }
  const dateWithOriginalTime = new Date(date);
  dateWithOriginalTime.setHours(originalDate.getHours(), originalDate.getMinutes(), originalDate.getSeconds(), 0);
  return formatISO(dateWithOriginalTime);
}

export function EditorDate<TRow extends object>(props: DataTableEditorProps<TRow>) {
  return <EditorDateBase {...props} formatValue={formatDateValue} />;
}

export function EditorDateTime<TRow extends object>(props: DataTableEditorProps<TRow>) {
  return <EditorDateBase {...props} formatValue={formatDateTimeValue} />;
}

function EditorDateBase<TRow extends object>({
  row,
  column,
  onRowChange,
  formatValue,
}: DataTableEditorProps<TRow> & { formatValue: (date: Date, originalValue: string | null) => string }) {
  const [originalValue] = useState(() => ((row as any)[column.key] as string) || null);
  const currentDate = originalValue ? parseISO(originalValue) : undefined;

  function getUpdatedRow(value: string | null): TRow {
    return { ...row, [column.key]: value, _touchedColumns: withTouched(row, column.key) };
  }

  return (
    <DatePicker
      label={editLabel(column)}
      hideLabel
      containerDisplay="contents"
      className="d-block"
      initialSelectedDate={currentDate}
      openOnInit
      inputProps={{ autoFocus: true }}
      trigger="onBlur"
      // Enter, Tab and clicking outside commit the draft and close the editor before the picker reports a blur.
      // Text that is not a complete date goes back to the original value rather than an earlier draft.
      onInputChange={(date) =>
        onRowChange(getUpdatedRow(date ? formatValue(date, originalValue) : date === null ? null : originalValue), false)
      }
      onChange={(value) => {
        // setTimeout avoids a React flushSync-during-render warning from the date picker.
        setTimeout(() => {
          onRowChange(getUpdatedRow(value ? formatValue(value, originalValue) : null), true);
        });
      }}
    />
  );
}

const BLANK_LIST_ITEM: ListItem = { id: '_BLANK_', label: '--None--', value: '' };

export function editorDropdown<TRow extends object>({
  values: providedValues,
  isMultiSelect,
}: {
  values: ListItem[];
  isMultiSelect: boolean;
}) {
  return function EditorDropdown({ row, column, onRowChange, onClose }: DataTableEditorProps<TRow>) {
    const allValues = useRef(new Set([BLANK_LIST_ITEM.value, ...providedValues.map((item) => item.value)]));
    const [values, setValues] = useState<ListItem[]>(() => [BLANK_LIST_ITEM, ...providedValues]);
    const selectedItemId = (row as any)[column.key] as string;

    // Ensure an inactive/selected value still shows as an option (runs once).
    useEffect(() => {
      if (isMultiSelect) {
        const selectedItemIds = selectedItemId ? selectedItemId.split(';') : [];
        const missingItems = selectedItemIds.filter((itemId) => !allValues.current.has(itemId));
        if (missingItems.length) {
          missingItems.forEach((itemId) => allValues.current.add(itemId));
          setValues((prev) => [...prev, ...missingItems.map((itemId) => ({ id: itemId, label: itemId, value: itemId }))]);
        }
      } else if (selectedItemId && !allValues.current.has(selectedItemId)) {
        allValues.current.add(selectedItemId);
        setValues((prev) => [...prev, { id: selectedItemId, label: selectedItemId, value: selectedItemId }]);
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    if (isMultiSelect) {
      const selectedItemIds = selectedItemId ? selectedItemId.split(';') : [];
      return (
        <Picklist
          label={editLabel(column)}
          hideLabel
          items={values}
          selectedItemIds={selectedItemIds}
          multiSelection
          omitMultiSelectPills
          scrollLength={10}
          inputProps={{ autoFocus: true }}
          onClose={() => onClose(true, true)}
          onChange={(items) =>
            onRowChange(
              {
                ...row,
                [column.key]: (items || [])
                  .map((item) => item.value)
                  .filter(Boolean)
                  .join(';'),
                _touchedColumns: withTouched(row, column.key),
              },
              false,
            )
          }
        />
      );
    }

    return (
      <ComboboxWithItems
        comboboxProps={{ label: editLabel(column), hideLabel: true, itemLength: 10, inputProps: { autoFocus: true } }}
        items={values}
        selectedItemId={selectedItemId}
        onSelected={(item) =>
          onRowChange({ ...row, [column.key]: item.value === '' ? null : item.value, _touchedColumns: withTouched(row, column.key) }, true)
        }
      />
    );
  };
}

export function editorRecordLookup<TRow extends object>({ sobjects }: { sobjects: string[] }) {
  return function EditorRecordLookup(props: DataTableEditorProps<TRow>) {
    const { row, column, onRowChange } = props;
    const currentValue = (row as any)[column.key] as string;
    const { org } = useContext(GridGenericContext) as { org: SalesforceOrgUi };
    const [selectedSobject, setSelectedSobject] = useState(sobjects[0]);

    if (!org || !selectedSobject) {
      return <EditorText {...props} />;
    }

    return (
      <RecordLookupCombobox
        org={org}
        sobjects={sobjects}
        allowManualMode
        comboboxProps={{
          label: editLabel(column),
          hideLabel: true,
          className: 'w-100',
          placeholder: `Search ${selectedSobject} by name or id`,
          inputProps: { autoFocus: true },
        }}
        manualModeInputProps={{ autoFocus: true, placeholder: `Enter ${selectedSobject} Id` }}
        value={currentValue}
        onChange={(value) => onRowChange({ ...row, [column.key]: value || null, _touchedColumns: withTouched(row, column.key) }, false)}
        onObjectChange={setSelectedSobject}
      />
    );
  };
}
