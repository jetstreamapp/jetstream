import { logger } from '@jetstream/shared/client-logger';
import { describeSObject } from '@jetstream/shared/data';
import { useCachedMetadataUpdates, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { getErrorMessage, orderObjectsBy } from '@jetstream/shared/utils';
import { Field, ListItem, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import ComboboxWithItems from '../form/combobox/ComboboxWithItemsVirtual';

function fieldsToListItem(field: Field[]): ListItem[] {
  return field.map((field) => ({
    id: field.name,
    label: field.label,
    value: field.name,
    meta: field,
    secondaryLabel: field.name,
    secondaryLabelOnNewLine: true,
  }));
}

export interface SobjectFieldComboboxRef {
  reload: () => void;
}

export interface SobjectFieldComboboxProps {
  className?: string;
  label?: string;
  helpText?: string;
  labelHelp?: string | null;
  isRequired?: boolean;
  disabled?: boolean;
  selectedOrg: SalesforceOrgUi;
  selectedSObject: string;
  selectedField: Maybe<Field>;
  isTooling?: boolean;
  filterFn?: (sobject: Field) => boolean;
  onSelectField: (selectedSObject: Field) => void;
}

export const SobjectFieldCombobox = forwardRef<unknown, SobjectFieldComboboxProps>(
  (
    {
      className,
      label = 'Fields',
      helpText,
      labelHelp,
      isRequired,
      disabled,
      selectedOrg,
      selectedSObject,
      selectedField,
      isTooling,
      filterFn = (_field) => true,
      onSelectField,
    },
    ref,
  ) => {
    const isMounted = useRef(true);
    // Incremented for every load and when the org or object changes so responses for a previous request are ignored
    const latestRequestId = useRef(0);
    const [loading, setLoading] = useState<boolean>(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [fields, setFields] = useState<ListItem[] | null>(null);

    useEffect(() => {
      isMounted.current = true;
      return () => {
        isMounted.current = false;
      };
    }, []);

    useImperativeHandle<unknown, SobjectFieldComboboxRef>(ref, () => ({
      reload() {
        setLoading(true);
        setFields(null);
        loadObjects();
      },
    }));

    const loadObjects = useCallback(
      async ({ isBackground = false }: { isBackground?: boolean } = {}) => {
        const requestId = ++latestRequestId.current;
        const isSuperseded = () => !isMounted.current || requestId !== latestRequestId.current;
        try {
          if (!isBackground) {
            setLoading(true);
          }
          const resultsWithCache = await describeSObject(selectedOrg, selectedSObject, isTooling);
          const results = resultsWithCache.data;
          if (isSuperseded()) {
            return;
          }
          setFields(fieldsToListItem(orderObjectsBy(results.fields.filter(filterFn), 'label')));
        } catch (ex) {
          if (isBackground) {
            logger.warn('Error updating fields in the background', ex);
            return;
          }
          logger.error(ex);
          if (isSuperseded()) {
            return;
          }
          setErrorMessage(getErrorMessage(ex));
        }
        if (!isBackground) {
          setLoading(false);
        }
      },
      [selectedOrg, isTooling, selectedSObject, filterFn],
    );

    useCachedMetadataUpdates({
      org: selectedOrg,
      getMetadata: () => (fields && !loading ? [{ type: 'describeSObject', sobject: selectedSObject, isTooling: !!isTooling }] : []),
      onChanged: () => loadObjects({ isBackground: true }),
    });

    // Clearing `loading` lets the effect below start the load for the new selection
    useNonInitialEffect(() => {
      latestRequestId.current++;
      setLoading(false);
      setFields(null);
      setErrorMessage(null);
    }, [selectedOrg?.uniqueId, selectedSObject, isTooling]);

    useEffect(() => {
      if (selectedOrg && !loading && !errorMessage && !fields) {
        loadObjects();
      }
    }, [selectedOrg, loading, errorMessage, loadObjects, fields]);

    return (
      <ComboboxWithItems
        comboboxProps={{
          className,
          label,
          helpText,
          errorMessage,
          hasError: !!errorMessage,
          labelHelp,
          isRequired,
          disabled,
          itemLength: 10,
          loading,
          placeholder: 'Select a Field',
        }}
        items={fields || []}
        selectedItemId={selectedField?.name}
        onSelected={(item) => onSelectField(item.meta)}
      />
    );
  },
);

export default SobjectFieldCombobox;
