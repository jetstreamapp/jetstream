import { Fragment } from 'react';

export interface SummaryItem {
  key: string;
  count: number;
  /** Reads after the count, such as "to create" */
  label: string;
  /** Element id of the section with the details */
  sectionId?: string;
  isProblem?: boolean;
}

interface MigrationSummaryLineProps {
  items: SummaryItem[];
  testId?: string;
}

export function goToSection(sectionId: string) {
  const section = document.getElementById(sectionId);
  section?.scrollIntoView({ block: 'start' });
  // Keyboard and screen reader users continue from the section, not from the link
  section?.focus({ preventScroll: true });
}

/** The totals of a screen in one line. Each links to its section, and a total of zero is left out. */
export const MigrationSummaryLine = ({ items, testId }: MigrationSummaryLineProps) => {
  const visibleItems = items.filter(({ count }) => count > 0);
  if (!visibleItems.length) {
    return null;
  }
  return (
    <p className="slds-text-body_regular slds-m-vertical_x-small" data-testid={testId}>
      {visibleItems.map(({ key, count, label, sectionId, isProblem }, i) => {
        const text = `${count.toLocaleString()} ${label}`;
        return (
          <Fragment key={key}>
            {i > 0 && <span className="slds-m-horizontal_x-small">·</span>}
            {sectionId ? (
              <button
                type="button"
                className={`slds-button ${isProblem ? 'slds-button_text-destructive' : ''}`}
                onClick={() => goToSection(sectionId)}
              >
                {text}
              </button>
            ) : (
              text
            )}
          </Fragment>
        );
      })}
    </p>
  );
};
