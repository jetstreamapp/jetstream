import { Icon, ScopedNotification } from '@jetstream/ui';
import type { AttentionItem } from './migration-attention';

interface MigrationAttentionProps {
  items: AttentionItem[];
  onOpen: (sobject: string) => void;
}

/** What to look at before going on. A user whose defaults are fine only reads this. */
export const MigrationAttention = ({ items, onOpen }: MigrationAttentionProps) => {
  if (!items.length) {
    return (
      <ScopedNotification theme="success" className="slds-m-bottom_small">
        No issues found. Continue to review.
      </ScopedNotification>
    );
  }
  return (
    <section className="slds-box slds-box_x-small slds-m-bottom_small" aria-label="Needs attention" data-testid="migration-attention">
      <h3 className="slds-text-heading_small">Needs attention ({items.length})</h3>
      <ul>
        {items.map(({ key, severity, sobject, message, outcome }) => (
          <li key={key} className="slds-m-top_xx-small">
            <Icon
              type="utility"
              icon={severity}
              description={severity === 'error' ? 'Error' : 'Warning'}
              className={`slds-icon slds-icon_xx-small slds-m-right_x-small slds-icon-text-${severity}`}
              omitContainer
            />
            <span className={severity === 'error' ? 'slds-text-color_error' : undefined}>{message}</span>
            {outcome && <span className={severity === 'error' ? 'slds-text-color_error' : 'slds-text-color_weak'}>. {outcome}.</span>}
            {sobject && (
              <button className="slds-button slds-m-left_x-small" aria-label={`Change: ${message}`} onClick={() => onOpen(sobject)}>
                {severity === 'error' ? 'Fix' : 'Change'}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
};
