import { useLocation } from '@docusaurus/router';
import { useEffect, useSyncExternalStore } from 'react';
import { parseSalesforceDomain } from './salesforce-domain';

/** Query parameter that pre-fills the domain, so Jetstream and admins can link to a page that already targets an org */
const DOMAIN_QUERY_PARAM = 'domain';
const MAX_DOMAIN_INPUT_LENGTH = 255;

// Held outside React so every component on a page (the install links and the message for an admin) shows the same org
let domainInput = '';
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

function getHost(value: string): string | null {
  const domain = parseSalesforceDomain(value);
  return domain.success ? domain.host : null;
}

/**
 * Keeps the domain in the address bar, so the page can be shared with the org already filled in.
 *
 * Only ever the host: visitors paste any Salesforce url, and its path and query can hold record ids or a session id
 * that must not end up in a link they share.
 */
function writeDomainToUrl() {
  const url = new URL(window.location.href);
  const host = getHost(domainInput);
  if (host) {
    url.searchParams.set(DOMAIN_QUERY_PARAM, host);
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

  const { search } = useLocation();

  // A page opened with a domain targets that org. Without one the visitor's own input is kept, so it follows them
  // between the install pages. The address bar is read instead of `search`, which does not see `writeDomainToUrl`.
  useEffect(() => {
    const domainFromUrl = new URLSearchParams(window.location.search).get(DOMAIN_QUERY_PARAM);
    // The address bar holds the host of what was typed, which must not replace what was typed
    if (domainFromUrl && domainFromUrl !== getHost(domainInput)) {
      setDomainInput(domainFromUrl);
    }
  }, [search]);

  function handleChange(newValue: string) {
    setDomainInput(newValue);
    writeDomainToUrl();
  }

  return [value, handleChange];
}
