import { ModalPromiseContainer } from '@jetstream/ui';
import { OrgGroups } from '../OrgGroups';

/**
 * OrgGroups along with the container its confirmation modals render in.
 * In its own file so that `@jetstream/ui` is only loaded after the spec has registered its `vi.doMock()` calls.
 */
export function OrgGroupsWithModals() {
  return (
    <>
      <ModalPromiseContainer />
      <OrgGroups />
    </>
  );
}
