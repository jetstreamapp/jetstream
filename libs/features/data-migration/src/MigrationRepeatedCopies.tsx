import { ScopedNotification } from '@jetstream/ui';
import { useEffect, useState } from 'react';
import type { MigrationRunHandle } from './useMigrationRun';

/** Says how many of the records that were read have been migrated before and will be inserted again */
export const MigrationRepeatedCopies = ({ migration: { controller, busy, revision } }: { migration: MigrationRunHandle }) => {
  const [counts, setCounts] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!controller || busy) {
      return;
    }
    let cancelled = false;
    controller
      .countRepeatedCopies()
      .then((result) => !cancelled && setCounts(result))
      // Only a hint: the review shows every record that is inserted
      .catch(() => !cancelled && setCounts({}));
    return () => {
      cancelled = true;
    };
  }, [controller, busy, revision]);

  const objects = Object.keys(counts);
  if (!objects.length) {
    return null;
  }
  return (
    <div data-testid="migration-repeated-copies">
      <ScopedNotification theme="warning" className="slds-m-horizontal_medium slds-m-top_small">
        {objects.map((sobject) => (
          <p key={sobject}>
            {controller?.plan.objects[sobject]?.label ?? sobject}: {counts[sobject].toLocaleString()} of these records{' '}
            {counts[sobject] === 1 ? 'was' : 'were'} migrated before. {counts[sobject] === 1 ? 'A copy is' : 'Copies are'} created again.
          </p>
        ))}
        <p>To update them instead, change the action to Upsert and match on previously migrated records.</p>
      </ScopedNotification>
    </div>
  );
};
