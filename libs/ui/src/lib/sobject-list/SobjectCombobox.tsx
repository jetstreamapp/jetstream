/* eslint-disable @typescript-eslint/no-explicit-any */
import { logger } from '@jetstream/shared/client-logger';
import { describeGlobal } from '@jetstream/shared/data';
import { useCachedMetadataUpdates, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { getErrorMessage, orderObjectsBy } from '@jetstream/shared/utils';
import { DescribeGlobalSObjectResult, ListItem, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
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
    // Incremented for every load and when the org or api changes so responses for a previous request are ignored
    const latestRequestId = useRef(0);
    const [loading, setLoading] = useState<boolean>(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [sobjects, setSObjects] = useState<DescribeGlobalSObjectResult[] | null>(null);
    // Filtered here instead of when loading, so a filter that was updated applies to the loaded objects
    const items = useMemo(() => sobjectToListItem(orderObjectsBy((sobjects || []).filter(filterFn), 'label')), [sobjects, filterFn]);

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
        const requestId = ++latestRequestId.current;
        const isSuperseded = () => !isMounted.current || requestId !== latestRequestId.current;
        try {
          if (!isBackground) {
            setLoading(true);
            setErrorMessage(null);
          }
          const resultsWithCache = await describeGlobal(selectedOrg, isTooling);
          if (isSuperseded()) {
            return;
          }
          setSObjects(resultsWithCache.data.sobjects);
        } catch (ex) {
          if (isBackground) {
            logger.warn('Error updating objects in the background', ex);
            return;
          }
          logger.error(ex);
          if (isSuperseded()) {
            return;
          }
          setErrorMessage(getErrorMessage(ex));
        }
        if (!isBackground && !isSuperseded()) {
          setLoading(false);
        }
      },
      [selectedOrg, isTooling],
    );

    useCachedMetadataUpdates({
      org: selectedOrg,
      getMetadata: () => (sobjects ? [{ type: 'describeGlobal', isTooling: !!isTooling }] : []),
      onChanged: () => {
        // A load that is in progress must not be superseded, it is what clears the loading state
        if (!loading) {
          loadObjects({ isBackground: true });
        }
      },
    });

    // Clearing `loading` lets the effect below start the load for the new org or api
    useNonInitialEffect(() => {
      latestRequestId.current++;
      setLoading(false);
      setSObjects(null);
      setErrorMessage(null);
    }, [selectedOrg?.uniqueId, isTooling]);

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
        items={items}
        selectedItemId={selectedSObject?.name}
        onSelected={(item) => onSelectedSObject(item.meta)}
      />
    );
  },
);

export default SobjectCombobox;
