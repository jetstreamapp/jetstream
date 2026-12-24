import { useEffect, useSyncExternalStore } from 'react';

/** Query parameter that pre-fills the domain, so Jetstream and admins can link to a page that already targets an org */
const DOMAIN_QUERY_PARAM = 'domain';
const MAX_DOMAIN_INPUT_LENGTH = 255;

// Held outside React so every component on a page (the install links and the message for an admin) shows the same org
let domainInput = '';
let didReadFromUrl = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setDomainInput(value: string) {
  domainInput = value.slice(0, MAX_DOMAIN_INPUT_LENGTH);
  listeners.forEach((listener) => listener());
}

/** Keeps the domain in the address bar, so the page can be shared with the org already filled in */
function writeDomainToUrl(value: string) {
  const url = new URL(window.location.href);
  if (value.trim()) {
    url.searchParams.set(DOMAIN_QUERY_PARAM, value.trim());
  } else {
    url.searchParams.delete(DOMAIN_QUERY_PARAM);
  }
  window.history.replaceState(window.history.state, '', url);
}

/** What the visitor entered as their Salesforce domain, shared by every component on the page and with the `domain` query parameter */
export function useSalesforceDomainInput(): [string, (value: string) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => domainInput,
    () => '',
  );

  useEffect(() => {
    if (didReadFromUrl) {
      return;
    }
    didReadFromUrl = true;
    const domainFromUrl = new URLSearchParams(window.location.search).get(DOMAIN_QUERY_PARAM);
    if (domainFromUrl) {
      setDomainInput(domainFromUrl);
    }
  }, []);

  function handleChange(newValue: string) {
    setDomainInput(newValue);
    writeDomainToUrl(newValue);
  }

  return [value, handleChange];
}
