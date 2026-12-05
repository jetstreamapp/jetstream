import { Grid, Icon, Modal } from '@jetstream/ui';
import { useState, type ReactNode } from 'react';

interface ExpandablePanelProps {
  title: string;
  description?: ReactNode;
  testId?: string;
  /** Called with whether the panel fills the screen, so a grid inside can size itself */
  children: (expanded: boolean) => ReactNode;
}

/** A titled section whose content can be opened full screen, for grids that are worked through row by row */
export const ExpandablePanel = ({ title, description, testId, children }: ExpandablePanelProps) => {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="slds-m-top_medium" data-testid={testId}>
      <Grid align="spread" verticalAlign="end">
        <div>
          <h3 className="slds-text-heading_small">{title}</h3>
          {description && <p className="slds-text-color_weak">{description}</p>}
        </div>
        <button className="slds-button slds-button_neutral slds-m-left_small slds-no-flex" onClick={() => setExpanded(true)}>
          <Icon type="utility" icon="expand_alt" className="slds-button__icon slds-button__icon_left" omitContainer />
          Full screen
        </button>
      </Grid>
      {expanded ? (
        <Modal header={title} tagline={description} size="lg" onClose={() => setExpanded(false)}>
          {children(true)}
        </Modal>
      ) : (
        <div className="slds-m-top_x-small">{children(false)}</div>
      )}
    </div>
  );
};
