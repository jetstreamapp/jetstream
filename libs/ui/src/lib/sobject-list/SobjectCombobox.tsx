/* eslint-disable @typescript-eslint/no-explicit-any */
import { logger } from '@jetstream/shared/client-logger';
import { describeGlobal } from '@jetstream/shared/data';
import { useCachedMetadataUpdates } from '@jetstream/shared/ui-utils';
import { getErrorMessage, orderObjectsBy } from '@jetstream/shared/utils';
import { DescribeGlobalSObjectResult, ListItem, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import ComboboxWithItemsVirtual from '../form/combobox/ComboboxWithItemsVirtual';
import { filterSobjectFn, filterToolingSobjectFn } from './ConnectedSobjectList';

function sobjectToListItem(sobjects: DescribeGlobalSObjectResult[]): ListItem[] {
  return sobjects.map((sobject) => ({
    id: sobject.name,
    label: sobject.label,
    value: sobject.name,
    meta: sobject,
    secondaryLabel: sobject.name,
    secondaryLabelOnNewLine: true,
  }));
}

export interface SobjectComboboxRef {
  reload: () => void;
}

export interface SobjectComboboxProps {
  className?: string;
  label?: string;
  helpText?: string;
  labelHelp?: string | null;
  isRequired?: boolean;
  disabled?: boolean;
  selectedOrg: SalesforceOrgUi;
  selectedSObject: Maybe<DescribeGlobalSObjectResult>;
  isTooling?: boolean;
  filterFn?: (sobject: DescribeGlobalSObjectResult) => boolean;
  onSelectedSObject: (selectedSObject: DescribeGlobalSObjectResult) => void;
}

export const SobjectCombobox = forwardRef<any, SobjectComboboxProps>(
  (
    {
      className,
      label = 'Objects',
      helpText,
      labelHelp,
      isRequired,
      disabled,
      selectedOrg,
      selectedSObject,
      isTooling,
      filterFn = isTooling ? filterToolingSobjectFn : filterSobjectFn,
      onSelectedSObject,
    },
    ref,
  ) => {
    const isMounted = useRef(true);
    const [loading, setLoading] = useState<boolean>(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [sobjects, setSObjects] = useState<ListItem[] | null>(null);

    useEffect(() => {
      isMounted.current = true;
      return () => {
        isMounted.current = false;
      };
    }, []);

    useImperativeHandle<any, SobjectComboboxRef>(ref, () => ({
      reload() {
        setLoading(true);
        setSObjects(null);
        loadObjects();
      },
    }));

    const loadObjects = useCallback(
      async ({ isBackground = false }: { isBackground?: boolean } = {}) => {
        const uniqueId = selectedOrg.uniqueId;
        const priorToolingValue = isTooling;
        try {
          if (!isBackground) {
            setLoading(true);
            setErrorMessage(null);
          }
          const resultsWithCache = await describeGlobal(selectedOrg, isTooling);
          const results = resultsWithCache.data;
          if (!isMounted.current || uniqueId !== selectedOrg.uniqueId || priorToolingValue !== isTooling) {
            return;
          }
          setSObjects(sobjectToListItem(orderObjectsBy(results.sobjects.filter(filterFn), 'label')));
        } catch (ex) {
          if (isBackground) {
            logger.warn('Error updating objects in the background', ex);
            return;
          }
          logger.error(ex);
          if (!isMounted.current || uniqueId !== selectedOrg.uniqueId || priorToolingValue !== isTooling) {
            return;
          }
          setErrorMessage(getErrorMessage(ex));
        }
        if (!isBackground) {
          setLoading(false);
        }
      },
      [filterFn, selectedOrg, isTooling],
    );

    useCachedMetadataUpdates({
      org: selectedOrg,
      getMetadata: () => (sobjects ? [{ type: 'describeGlobal', isTooling: !!isTooling }] : []),
      onChanged: () => loadObjects({ isBackground: true }),
    });

    useEffect(() => {
      if (selectedOrg && !loading && !errorMessage && !sobjects) {
        loadObjects();
      }
    }, [selectedOrg, loading, errorMessage, loadObjects, sobjects]);

    return (
      <ComboboxWithItemsVirtual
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
          placeholder: 'Select an Object',
        }}
        items={sobjects || []}
        selectedItemId={selectedSObject?.name}
        onSelected={(item) => onSelectedSObject(item.meta)}
      />
    );
  },
);

export default SobjectCombobox;
