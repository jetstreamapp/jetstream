import { logger } from '@jetstream/shared/client-logger';
import { readMetadata } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AssignmentRuleDetails, AssignmentRulesMetadata, normalizeAssignmentRules } from '../utils/assignment-rule-details';

export interface AssignmentRuleDetailsState {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  rules: AssignmentRuleDetails[];
}

/**
 * Reads the entries of every assignment rule on an object, which are only available from the Metadata API.
 * Nothing is requested until `loadDetails` is called, and a failed request is retried on the next call.
 *
 * The org and object must not change for the lifetime of the calling component (use a `key`), which is
 * what keeps a late response from being shown for a different org or object.
 */
export function useAssignmentRuleDetails(selectedOrg: SalesforceOrgUi, sobject: string) {
  const isMounted = useRef(true);
  const [details, setDetails] = useState<AssignmentRuleDetailsState>({ status: 'idle', rules: [] });

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const loadDetails = useCallback(async () => {
    if (details.status === 'loading' || details.status === 'loaded') {
      return;
    }
    setDetails({ status: 'loading', rules: [] });
    try {
      const rules = normalizeAssignmentRules(await readMetadata<AssignmentRulesMetadata>(selectedOrg, 'AssignmentRules', [sobject]));
      if (isMounted.current) {
        setDetails({ status: 'loaded', rules });
      }
    } catch (ex) {
      logger.warn('Could not read assignment rule metadata', ex);
      if (isMounted.current) {
        setDetails({ status: 'error', rules: [] });
      }
    }
  }, [details.status, selectedOrg, sobject]);

  return { details, loadDetails };
}
