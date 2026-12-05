import { css } from '@emotion/react';
import { Grid, ProgressStepIndicator, ProgressStepIndicatorListItem } from '@jetstream/ui';
import type { ReactNode } from 'react';
import { HeaderActionsPortal } from './HeaderActionsPortal';

export type MigrationStep = 'scope' | 'read' | 'resolve' | 'review' | 'run';

const STEPS: { name: MigrationStep; label: string }[] = [
  { name: 'scope', label: 'Choose what to move' },
  { name: 'read', label: 'Read the records' },
  { name: 'resolve', label: 'Objects and lookups' },
  { name: 'review', label: 'Review' },
  { name: 'run', label: 'Migrate' },
];

interface MigrationStepIndicatorProps {
  /** The element in the page header, below the buttons, that hosts the indicator */
  container: HTMLElement | null;
  step: MigrationStep;
  /** Earlier steps the user can jump back to from here */
  reachableSteps?: MigrationStep[];
  onStepChange?: (step: MigrationStep) => void;
  /** Shown to the left of the step text, for a link that belongs to the step rather than with its buttons */
  leading?: ReactNode;
}

/** Where the user is in the migration. Sits in the page header below the buttons, like Load Records. */
export const MigrationStepIndicator = ({ container, step, reachableSteps = [], onStepChange, leading }: MigrationStepIndicatorProps) => {
  const currentStepIdx = STEPS.findIndex(({ name }) => name === step);
  return (
    <HeaderActionsPortal container={container}>
      <Grid testId="migration-progress" verticalAlign="center" align="end">
        {leading && <span className="slds-m-right_medium">{leading}</span>}
        <span className="slds-text-title slds-m-right_small">
          Step {currentStepIdx + 1} of {STEPS.length}: {STEPS[currentStepIdx].label}
        </span>
        <ProgressStepIndicator
          currentStep={currentStepIdx}
          className="slds-progress_shade"
          css={css`
            width: 9rem;
            max-width: 9rem;
            flex: 0 0 auto;
            .slds-progress__item.slds-is-completed .slds-progress__marker_icon {
              border-color: var(--slds-g-color-neutral-base-95, #f3f3f3);
            }
          `}
        >
          {STEPS.map(({ name, label }, i) => (
            <ProgressStepIndicatorListItem
              key={name}
              step={i}
              stepText={label}
              isActive={currentStepIdx === i}
              isComplete={currentStepIdx > i}
              onChangeStep={i < currentStepIdx && onStepChange && reachableSteps.includes(name) ? () => onStepChange(name) : undefined}
            />
          ))}
        </ProgressStepIndicator>
      </Grid>
    </HeaderActionsPortal>
  );
};
