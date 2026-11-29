import { css } from '@emotion/react';
import { Children, Fragment, FunctionComponent } from 'react';

export interface PageHeaderActionsProps {
  // Use actions for title role, and controls for second row
  colType: 'actions' | 'controls';
  buttonType: 'separate' | 'list-group';
  children?: React.ReactNode;
}

export const PageHeaderActions: FunctionComponent<PageHeaderActionsProps> = ({ colType, buttonType, children }) => {
  return (
    <div
      className={`slds-page-header__col-${colType}`}
      css={css`
        ${colType === 'actions' ? 'margin-left: auto;' : ''}
      `}
    >
      <div
        className="slds-page-header__controls"
        css={css`
          /* Spacing is owned by the container so a child that renders nothing does not leave a doubled gap behind */
          gap: 0.25rem;

          && > .slds-page-header__control {
            margin-left: 0;
          }

          > .slds-page-header__control:empty {
            display: none;
          }

          .slds-button {
            white-space: nowrap;
          }
        `}
      >
        {children &&
          buttonType === 'separate' &&
          // eslint-disable-next-line react/jsx-no-useless-fragment
          Children.map(children, (child) => <Fragment>{child && <div className="slds-page-header__control">{child}</div>}</Fragment>)}

        {children && buttonType === 'list-group' && (
          <div className="slds-page-header__control">
            <ul className="slds-button-group-list">
              {Children.map(children, (child) => (
                <li>{child}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
};

export default PageHeaderActions;
