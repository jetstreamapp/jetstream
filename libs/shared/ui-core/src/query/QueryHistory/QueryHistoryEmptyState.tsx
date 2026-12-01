import { EmptyState } from '@jetstream/ui';
import { Fragment, FunctionComponent, useEffect, useState } from 'react';
import { fromQueryHistoryState } from '../..';

export interface QueryHistoryEmptyStateProps {
  whichType: fromQueryHistoryState.QueryHistoryType;
  whichOrg: fromQueryHistoryState.WhichOrgType;
}

export const QueryHistoryEmptyState: FunctionComponent<QueryHistoryEmptyStateProps> = ({ whichType, whichOrg }) => {
  const [text1, setText1] = useState('');
  const [text2, setText2] = useState('');

  useEffect(() => {
    if (whichType === 'HISTORY') {
      if (whichOrg === 'SELECTED') {
        setText1(`You don't have any query history for the selected org.`);
      } else {
        setText1(`You don't have any saved query history.`);
      }
      setText2(`Come back once you have performed some queries.`);
    } else {
      if (whichOrg === 'SELECTED') {
        setText1(`You don't have any saved queries for the currently selected org.`);
      } else {
        setText1(`You don't have any saved queries.`);
      }
      setText2(`Use the star on any query in your history to save it, then organize it with folders and tags.`);
    }
  }, [whichType, whichOrg]);

  return (
    // eslint-disable-next-line react/jsx-no-useless-fragment
    <Fragment>
      <EmptyState headline={text1} subHeading={text2}></EmptyState>
    </Fragment>
  );
};

export default QueryHistoryEmptyState;
