import type { DescribeMap, OrgClient } from '@jetstream/data-migration-engine';
import { useEffect, useState } from 'react';

interface DescribeResult {
  describes: DescribeMap;
  /** Objects whose fields could not be read */
  failed: string[];
}

interface OrgDescribes extends DescribeResult {
  retry: () => void;
}

const NO_DESCRIBES: DescribeResult = { describes: {}, failed: [] };

/** The fields of the objects in one org. The client answers from memory for an object that was described before. */
export function useDescribes(client: OrgClient | null, sobjects: string[]): OrgDescribes {
  const [state, setState] = useState<{ client: OrgClient | null; result: DescribeResult }>({ client, result: NO_DESCRIBES });
  /** Bumped to ask again. What was answered is not requested twice. */
  const [attempt, setAttempt] = useState(0);
  const sobjectsKey = JSON.stringify(sobjects);
  useEffect(() => {
    let cancelled = false;
    const update = (change: (prior: DescribeResult) => DescribeResult) =>
      !cancelled && setState((prior) => ({ client, result: change(prior.client === client ? prior.result : NO_DESCRIBES) }));
    (JSON.parse(sobjectsKey) as string[]).forEach((sobject) =>
      client
        ?.describe(sobject)
        .then((describe) =>
          update(({ describes, failed }) => ({
            describes: { ...describes, [sobject]: describe },
            failed: failed.filter((name) => name !== sobject),
          })),
        )
        .catch(() => update(({ describes, failed }) => ({ describes, failed: [...failed.filter((name) => name !== sobject), sobject] }))),
    );
    return () => {
      cancelled = true;
    };
  }, [client, sobjectsKey, attempt]);
  return { ...(state.client === client ? state.result : NO_DESCRIBES), retry: () => setAttempt((current) => current + 1) };
}
