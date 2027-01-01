import { getUnsupportedReason, isCommonObject } from '@jetstream/data-migration-engine';
import { clearCacheForOrg, describeGlobal, describeSObject } from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DescribeGlobalSObjectResult, DescribeSObjectResult, ListItem, SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type ObjectsByName = Map<string, DescribeGlobalSObjectResult>;

interface OrgObjects {
  /** Null until they are known */
  objects: ObjectsByName | null;
  loading: boolean;
  error: string | null;
}

const NO_OBJECTS: OrgObjects = { objects: null, loading: false, error: null };

function useOrgObjects(org: SalesforceOrgUi | null, version: number): OrgObjects {
  const [state, setState] = useState<OrgObjects>(NO_OBJECTS);
  useEffect(() => {
    let cancelled = false;
    setState({ ...NO_OBJECTS, loading: !!org });
    if (org) {
      describeGlobal(org)
        .then(
          ({ data }) =>
            !cancelled &&
            setState({ objects: new Map(data.sobjects.map((sobject) => [sobject.name, sobject])), loading: false, error: null }),
        )
        .catch((ex) => !cancelled && setState({ objects: null, loading: false, error: getErrorMessage(ex) }));
    }
    return () => {
      cancelled = true;
    };
  }, [org, version]);
  return state;
}

/** The objects of both orgs and the fields of the ones on the page. `targetOrg` is null until it can be used. */
export function useScopeMetadata(sourceOrg: SalesforceOrgUi | null, targetOrg: SalesforceOrgUi | null) {
  /** Bumped to read both orgs again */
  const [version, setVersion] = useState(0);
  const source = useOrgObjects(sourceOrg, version);
  const target = useOrgObjects(targetOrg, version);
  const [described, setDescribed] = useState<{
    describes: Record<string, DescribeSObjectResult>;
    errors: Record<string, string>;
  }>({ describes: {}, errors: {} });
  /** Each object is described once, however many cards ask for it. Replaced to disregard answers still on their way. */
  const requestedDescribes = useRef(new Set<string>());

  const loadDescribe = useCallback(
    (sobject: string) => {
      const requested = requestedDescribes.current;
      if (!sourceOrg || requested.has(sobject)) {
        return;
      }
      requested.add(sobject);
      setDescribed(({ describes, errors: { [sobject]: _previous, ...errors } }) => ({ describes, errors }));
      describeSObject(sourceOrg, sobject)
        .then(({ data }) => {
          if (requested === requestedDescribes.current) {
            setDescribed(({ describes, errors }) => ({ describes: { ...describes, [sobject]: data }, errors }));
          }
        })
        .catch((ex) => {
          if (requested === requestedDescribes.current) {
            // Forgotten, so it can be asked for again
            requested.delete(sobject);
            setDescribed(({ describes, errors }) => ({ describes, errors: { ...errors, [sobject]: getErrorMessage(ex) } }));
          }
        });
    },
    [sourceOrg],
  );

  /** Must accompany a change of source org, whose fields are others */
  const resetDescribes = useCallback(() => {
    requestedDescribes.current = new Set();
    setDescribed({ describes: {}, errors: {} });
  }, []);

  /** Drops the stored copy of both orgs' objects and fields, then reads again what the page is showing */
  async function reloadMetadata() {
    await Promise.all([sourceOrg, targetOrg].map((org) => org && clearCacheForOrg(org)));
    requestedDescribes.current = new Set();
    Object.keys(described.describes).forEach(loadDescribe);
    setVersion((current) => current + 1);
  }

  /** Why records of an object cannot be migrated, from what both orgs say about it */
  const getTargetReason = useCallback(
    (sobject: string) => {
      const sourceObject = source.objects?.get(sobject);
      if (source.objects && !sourceObject?.queryable) {
        return `${sobject} records cannot be read from the source org`;
      }
      const targetObject = target.objects?.get(sobject);
      if (target.objects && !targetObject) {
        return `${sobject} does not exist in the target org, or you do not have access to it`;
      }
      // Until the target is known, an object nobody can create records of in the source is left out
      return (targetObject ?? sourceObject)?.createable === false ? `You cannot create ${sobject} records in the target org` : null;
    },
    [source.objects, target.objects],
  );

  /** Objects that can be migrated, the ones people usually choose first */
  const objectItems = useMemo(
    () =>
      Array.from(source.objects?.values() ?? [])
        .filter(({ name }) => !getUnsupportedReason(name) && !getTargetReason(name))
        .sort(
          (objectA, objectB) =>
            Number(isCommonObject(objectB.name)) - Number(isCommonObject(objectA.name)) || objectA.label.localeCompare(objectB.label),
        )
        .map(({ name, label }): ListItem => ({ id: name, label: `${label} (${name})`, value: name })),
    [source.objects, getTargetReason],
  );

  return {
    version,
    source,
    target,
    describes: described.describes,
    describeErrors: described.errors,
    objectItems,
    getTargetReason,
    loadDescribe,
    resetDescribes,
    reloadMetadata,
    retry: () => setVersion((current) => current + 1),
  };
}
