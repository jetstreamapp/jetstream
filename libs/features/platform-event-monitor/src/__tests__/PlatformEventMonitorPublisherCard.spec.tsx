import { describeSObject } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformEventMonitorPublisherCard } from '../PlatformEventMonitorPublisherCard';

vi.hoisted(() => {
  // The `@jetstream/ui` barrel reads `ResizeObserver` while it is being evaluated
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const mocks = vi.hoisted(() => ({ renderedFields: null as string[] | null }));

vi.mock('@jetstream/shared/data', () => ({ describeSObject: vi.fn(), clearCacheForOrg: vi.fn() }));
vi.mock('@jetstream/record-form', () => ({
  mockPicklistValuesFromSobjectDescribe: () => ({}),
  UiRecordForm: ({ sobjectFields, onChange }: { sobjectFields: { name: string }[]; onChange: (record: object) => void }) => {
    mocks.renderedFields = sobjectFields.map(({ name }) => name);
    return (
      <div data-testid="record-form">
        <button onClick={() => onChange({ [sobjectFields[0].name]: 'typed value' })}>Fill form</button>
      </div>
    );
  },
}));
vi.mock('@jetstream/ui/app-state', () => ({ fromAppState: {}, useOperationAccess: () => ({ allowed: true }) }));

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

let pendingDescribes: { key: string; resolve: (fieldName: string) => void; reject: (error: Error) => void }[];

function setup() {
  const publish = vi.fn();
  const getElement = (selectedOrg: SalesforceOrgUi, selectedPublishEvent: string | null) => (
    <PlatformEventMonitorPublisherCard
      selectedOrg={selectedOrg}
      serverUrl=""
      loadingPlatformEvents={false}
      picklistKey={1}
      platformEventsList={[]}
      selectedPublishEvent={selectedPublishEvent}
      onSelectedPublishEvent={vi.fn()}
      publish={publish}
    />
  );
  const { rerender } = render(getElement(orgA, 'Order__e'));
  return { publish, select: (org: SalesforceOrgUi, event: string | null) => rerender(getElement(org, event)) };
}

const getPublishButton = () => screen.getByRole('button', { name: /Publish Event/ });

function clickPublish() {
  fireEvent.click(getPublishButton());
}

describe('PlatformEventMonitorPublisherCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.renderedFields = null;
    pendingDescribes = [];
    vi.mocked(describeSObject).mockImplementation(
      (org, name) =>
        new Promise((resolve, reject) => {
          pendingDescribes.push({
            key: `${org.uniqueId}:${name}`,
            resolve: (fieldName) =>
              resolve({ data: { name, fields: [{ name: fieldName, createable: true }] } } as Awaited<ReturnType<typeof describeSObject>>),
            reject,
          });
        }),
    );
  });

  it('shows the fields of the selected event when the prior describe returns last', async () => {
    const { select } = setup();
    select(orgA, 'Shipment__e');
    await act(async () => pendingDescribes[1].resolve('ShipmentField'));
    await act(async () => pendingDescribes[0].resolve('OrderField'));

    expect(mocks.renderedFields).toEqual(['ShipmentField']);
  });

  it.each([
    { changed: 'another event', org: orgA, event: 'Shipment__e' },
    { changed: 'the same event in another org', org: orgB, event: 'Order__e' },
  ])('does not publish the prior form to $changed', async ({ org, event }) => {
    const { select, publish } = setup();
    await act(async () => pendingDescribes[0].resolve('OrderField'));
    expect(screen.getByTestId('record-form')).toBeTruthy();

    select(org, event);
    expect(screen.queryByTestId('record-form')).toBeNull();
    clickPublish();

    await act(async () => pendingDescribes[1].reject(new Error('Timeout')));
    expect(screen.queryByTestId('record-form')).toBeNull();
    clickPublish();

    expect(publish).not.toHaveBeenCalled();
  });

  it('does not carry the values of the prior event over when the selection changes', async () => {
    const { select, publish } = setup();
    await act(async () => pendingDescribes[0].resolve('OrderField'));
    fireEvent.click(screen.getByRole('button', { name: 'Fill form' }));

    select(orgA, 'Shipment__e');
    await act(async () => pendingDescribes[1].resolve('ShipmentField'));
    await act(async () => clickPublish());

    expect(publish).toHaveBeenCalledExactlyOnceWith('Shipment__e', {});
  });

  it('does not show the result of publishing the prior event', async () => {
    const { select, publish } = setup();
    let finishPublish: (eventId: string) => void = () => undefined;
    publish.mockImplementation(() => new Promise((resolve) => (finishPublish = resolve)));
    await act(async () => pendingDescribes[0].resolve('OrderField'));
    clickPublish();
    expect(publish).toHaveBeenCalledTimes(1);

    select(orgA, 'Shipment__e');
    await act(async () => finishPublish('event-1'));

    expect(screen.queryByText(/event-1/)).toBeNull();
  });
});
