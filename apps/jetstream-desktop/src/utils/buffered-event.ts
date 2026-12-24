/**
 * An event whose payloads are kept until something subscribes, for messages that can arrive before the page is ready
 * to handle them.
 */
export function createBufferedEvent<TPayload>() {
  const subscribers = new Set<(payload: TPayload) => void>();
  let pendingPayloads: TPayload[] = [];

  return {
    emit: (payload: TPayload) => {
      if (subscribers.size === 0) {
        pendingPayloads.push(payload);
        return;
      }
      subscribers.forEach((subscriber) => subscriber(payload));
    },
    subscribe: (subscriber: (payload: TPayload) => void) => {
      subscribers.add(subscriber);
      const payloads = pendingPayloads;
      pendingPayloads = [];
      payloads.forEach((payload) => subscriber(payload));
      return () => {
        subscribers.delete(subscriber);
      };
    },
  };
}
