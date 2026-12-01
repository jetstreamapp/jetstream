import { AccessUser, searchUsers } from '@jetstream/feature/analysis-shared';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { ListItem, SalesforceOrgUi } from '@jetstream/types';
import { ComboboxWithItemsTypeAhead } from '@jetstream/ui';
import { FunctionComponent, useCallback, useMemo, useRef, useState } from 'react';

function userToListItem(user: AccessUser): ListItem<string, AccessUser> {
  const details = [user.username, user.profileName, user.isActive ? null : 'Inactive'].filter(Boolean);
  return {
    id: user.id,
    value: user.id,
    label: user.name,
    secondaryLabel: details.join(' · '),
    secondaryLabelOnNewLine: true,
    title: user.id,
    meta: user,
  };
}

export interface AccessExplainerUserComboboxProps {
  selectedOrg: SalesforceOrgUi;
  selectedUser: AccessUser | null;
  onSelected: (user: AccessUser | null) => void;
}

/** Lists active users up front and searches every user by name, username, email or id while typing */
export const AccessExplainerUserCombobox: FunctionComponent<AccessExplainerUserComboboxProps> = ({
  selectedOrg,
  selectedUser,
  onSelected,
}) => {
  const latestSearchId = useRef(0);
  const [users, setUsers] = useState<AccessUser[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSearch = useCallback(
    async (searchTerm: string) => {
      const searchId = ++latestSearchId.current;
      try {
        const results = await searchUsers(selectedOrg, searchTerm);
        if (searchId === latestSearchId.current) {
          setUsers(results);
          setErrorMessage(null);
        }
      } catch (ex) {
        if (searchId === latestSearchId.current) {
          setUsers([]);
          setErrorMessage(getErrorMessage(ex));
        }
      }
    },
    [selectedOrg],
  );

  // The selected user must stay in the list or the combobox cannot show their name once the results change
  const items = useMemo(() => {
    const isSelectedListed = !selectedUser || users.some(({ id }) => id === selectedUser.id);
    return (isSelectedListed || !selectedUser ? users : [selectedUser, ...users]).map(userToListItem);
  }, [users, selectedUser]);

  return (
    <ComboboxWithItemsTypeAhead
      comboboxProps={{
        label: 'User',
        isRequired: true,
        placeholder: 'Search by name, username or email',
        noItemsPlaceholder: 'No users found',
        itemLength: 10,
        hasError: !!errorMessage,
        errorMessage,
      }}
      items={items}
      onSearch={handleSearch}
      selectedItemId={selectedUser?.id}
      onSelected={(item) => onSelected(item?.meta ?? null)}
    />
  );
};
