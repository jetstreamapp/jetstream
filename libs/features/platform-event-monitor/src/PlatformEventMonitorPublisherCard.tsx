import { mockPicklistValuesFromSobjectDescribe, UiRecordForm } from '@jetstream/record-form';
import { clearCacheForOrg, describeSObject } from '@jetstream/shared/data';
import { useNonInitialEffect, useReducerFetchFn } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DescribeSObjectResult, ListItem, Maybe, PicklistFieldValues, SalesforceOrgUi, SalesforceRecord } from '@jetstream/types';
import {
  AssistiveStatus,
  Card,
  ComboboxWithItems,
  DisabledReasonButton,
  Grid,
  Icon,
  ScopedNotification,
  Spinner,
  Tooltip,
} from '@jetstream/ui';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { formatRelative } from 'date-fns/formatRelative';
import { Fragment, FunctionComponent, useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { PlatformEventObject } from './platform-event-monitor.types';
import { getPublishStatusMessage, PublishEventResponse } from './platform-event-monitor.utils';

export interface PlatformEventMonitorPublisherCardProps {
  selectedOrg: SalesforceOrgUi;
  serverUrl: string;
  loadingPlatformEvents: boolean;
  picklistKey: string | number;
  platformEventsList: ListItem<string, PlatformEventObject>[];
  selectedPublishEvent: Maybe<string>;
  onSelectedPublishEvent: (id: string) => void;
  publish: (platformEventName: string, data: any) => Promise<string>;
}

interface PublishEventDescribe {
  orgUniqueId: string;
  describe: DescribeSObjectResult;
  lastRefreshed: string;
  picklistValues: PicklistFieldValues;
}

export const PlatformEventMonitorPublisherCard: FunctionComponent<PlatformEventMonitorPublisherCardProps> = ({
  selectedOrg,
  loadingPlatformEvents,
  picklistKey,
  platformEventsList,
  selectedPublishEvent,
  onSelectedPublishEvent,
  publish,
}) => {
  const isMounted = useRef(true);
  // Incremented for every request and when the event or org changes so responses for a previous selection are ignored
  const latestDescribeId = useRef(0);
  const latestPublishId = useRef(0);
  const writeAccess = useOperationAccess('records.write');

  const [
    { loading: sobjectDescribeLoading, data: sobjectDescribeData, hasError: sobjectDescribeError, errorMessage: sobjectDescribeErrorMsg },
    dispatchSobjectDescribe,
  ] = useReducer(useReducerFetchFn<PublishEventDescribe>(), {
    hasLoaded: false,
    loading: false,
    hasError: false,
    data: null,
  });

  const [publishLoading, setPublishLoading] = useState(false);
  const [publishKey, setPublishKey] = useState<number>(1);
  const [publishEventRecord, setPublishEventRecord] = useState<SalesforceRecord>({});
  const [publishEventResponse, setPublishEventResponse] = useState<PublishEventResponse | null>(null);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const fetchSobjectDescribe = useCallback(
    async (clearCache = false) => {
      const describeId = ++latestDescribeId.current;
      const isSuperseded = () => !isMounted.current || describeId !== latestDescribeId.current;
      try {
        if (!selectedPublishEvent) {
          return null;
        }
        dispatchSobjectDescribe({ type: 'REQUEST' });
        if (clearCache) {
          await clearCacheForOrg(selectedOrg);
        }
        const results = await describeSObject(selectedOrg, selectedPublishEvent);
        const picklistValues = mockPicklistValuesFromSobjectDescribe(results.data);
        // remove readonly fields
        results.data.fields = results.data.fields.filter((field) => field.createable);
        if (isSuperseded()) {
          return;
        }
        dispatchSobjectDescribe({
          type: 'SUCCESS',
          payload: {
            orgUniqueId: selectedOrg.uniqueId,
            describe: results.data,
            lastRefreshed: `Last updated ${formatRelative(results.cache?.age || new Date().getTime(), new Date())}`,
            picklistValues,
          },
        });
      } catch (ex) {
        // ignore error if component is unmounted or if user changes org
        if (isSuperseded() || getErrorMessage(ex) === 'The requested resource does not exist') {
          return;
        }
        dispatchSobjectDescribe({ type: 'ERROR', payload: { errorMessage: getErrorMessage(ex) } });
      }
    },
    [selectedOrg, selectedPublishEvent],
  );

  useEffect(() => {
    latestDescribeId.current++;
    latestPublishId.current++;
    setPublishLoading(false);
    if (selectedPublishEvent) {
      fetchSobjectDescribe();
      setPublishEventResponse(null);
    }
  }, [fetchSobjectDescribe, selectedOrg, selectedPublishEvent]);

  // Refreshing the event list can select another event without going through the dropdown
  useNonInitialEffect(() => {
    clearForm();
  }, [selectedPublishEvent]);

  const publishEvent = useCallback(
    async (record: SalesforceRecord) => {
      if (!selectedPublishEvent) {
        return;
      }
      const publishId = ++latestPublishId.current;
      const isSuperseded = () => !isMounted.current || publishId !== latestPublishId.current;
      try {
        setPublishLoading(true);
        const results = await publish(selectedPublishEvent, record);
        if (!isSuperseded()) {
          setPublishEventResponse({ success: true, eventId: results });
        }
      } catch (ex) {
        if (!isSuperseded()) {
          setPublishEventResponse({ success: false, errorMessage: getErrorMessage(ex) });
        }
      } finally {
        if (!isSuperseded()) {
          setPublishLoading(false);
        }
      }
    },
    [publish, selectedPublishEvent],
  );

  // The prior describe stays in state while the next one loads or after it fails. The form must only be shown, and
  // published, for the event it was built from.
  const activeDescribeData =
    sobjectDescribeData?.orgUniqueId === selectedOrg.uniqueId && sobjectDescribeData.describe.name === selectedPublishEvent
      ? sobjectDescribeData
      : null;
  const publishDisabled = !activeDescribeData || sobjectDescribeLoading;

  /**
   * Deliberately a button click and not a form submit: record form fields commit their value on blur, so
   * Enter in a field (implicit submission) would publish a real event without the value being typed.
   */
  function handlePublish() {
    if (publishLoading || publishDisabled) {
      return;
    }
    publishEvent(publishEventRecord);
  }

  function handlePlatformEventChange(item: ListItem<string, any>) {
    onSelectedPublishEvent(item.id);
    clearForm();
  }

  function clearForm() {
    setPublishEventRecord({});
    setPublishKey((key) => key + 1);
  }

  // The publish outcome renders as a static notification, which screen readers do not announce
  const publishStatusMessage = getPublishStatusMessage(publishLoading, publishEventResponse);

  return (
    <Card
      testId="platform-event-monitor-publisher-card"
      className="slds-grow"
      icon={{ type: 'standard', icon: 'record_create' }}
      title="Publish Event"
      actions={
        <DisabledReasonButton
          className="slds-button slds-button_brand slds-is-relative"
          disabled={publishDisabled || !writeAccess.allowed}
          disabledReason={writeAccess.deniedReason}
          onClick={() => handlePublish()}
        >
          Publish Event
          {publishLoading && <Spinner className="slds-spinner slds-spinner_small" />}
        </DisabledReasonButton>
      }
    >
      {(loadingPlatformEvents || (sobjectDescribeLoading && !!selectedPublishEvent)) && <Spinner />}
      <AssistiveStatus debounceMs={300} message={publishStatusMessage} />
      <Grid vertical>
        <Grid verticalAlign="end">
          <div className="slds-grow">
            <ComboboxWithItems
              key={picklistKey}
              comboboxProps={{
                label: 'Platform Events',
                itemLength: 10,
              }}
              items={platformEventsList}
              selectedItemId={selectedPublishEvent}
              onSelected={handlePlatformEventChange}
            />
          </div>
        </Grid>
        {publishEventResponse && publishEventResponse.success && (
          <div className="slds-m-top_x-small">
            <ScopedNotification theme="success">Event Id: {publishEventResponse.eventId}</ScopedNotification>
          </div>
        )}
        {publishEventResponse && !publishEventResponse.success && (
          <div className="slds-m-top_x-small">
            <ScopedNotification theme="error">
              There was an error publishing your event:
              <p>{publishEventResponse.errorMessage}</p>
            </ScopedNotification>
          </div>
        )}
        {sobjectDescribeError && (
          <div className="slds-m-top_x-small">
            <ScopedNotification theme="error">
              There was a problem loading the fields for the event:
              <p>{sobjectDescribeErrorMsg}</p>
            </ScopedNotification>
          </div>
        )}
        <div>
          {activeDescribeData && (
            <Fragment>
              {!!activeDescribeData.describe.fields.length && (
                <Fragment>
                  <UiRecordForm
                    key={publishKey}
                    org={selectedOrg}
                    action="create"
                    sobjectFields={activeDescribeData.describe.fields}
                    picklistValues={activeDescribeData.picklistValues}
                    record={publishEventRecord}
                    onChange={setPublishEventRecord}
                  />
                  <Grid align="end" className="slds-m-right_xx-small">
                    <button type="button" className="slds-button slds-button_neutral" onClick={clearForm}>
                      <Icon type="utility" icon="clear" className="slds-button__icon slds-button__icon_left" omitContainer />
                      Clear Form
                    </button>
                  </Grid>
                </Fragment>
              )}
              {!activeDescribeData.describe.fields.length && (
                <div className="slds-m-top_medium">
                  This platform event does not have any custom fields.
                  <Tooltip id={`sobject-list-refresh-tooltip`} content={activeDescribeData.lastRefreshed}>
                    <button
                      type="button"
                      className="slds-button slds-button_icon slds-button_icon-container"
                      disabled={loadingPlatformEvents}
                      onClick={() => fetchSobjectDescribe(true)}
                    >
                      <Icon
                        type="utility"
                        icon="refresh"
                        description="Reload platform events"
                        className="slds-button__icon"
                        omitContainer
                      />
                    </button>
                  </Tooltip>
                </div>
              )}
            </Fragment>
          )}
        </div>
      </Grid>
    </Card>
  );
};
