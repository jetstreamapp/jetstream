import { DeployResultStatus } from '@jetstream/types';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DeployMetadataProgressSummary } from '../DeployMetadataProgressSummary';

function renderSummary(status: DeployResultStatus, totalProcessed: number, totalItems: number) {
  const { container } = render(
    <DeployMetadataProgressSummary
      title="Validate Results"
      status={status}
      totalProcessed={totalProcessed}
      totalErrors={0}
      totalItems={totalItems}
    />,
  );
  return { hasSpinner: !!container.querySelector('.slds-spinner'), text: container.textContent };
}

describe('DeployMetadataProgressSummary', () => {
  it('shows a spinner when every item is processed but the deployment is still running', () => {
    expect(renderSummary('InProgress', 17, 17).hasSpinner).toBe(true);
    expect(renderSummary('Canceling', 17, 17).hasSpinner).toBe(true);
  });

  it('shows the percentage while items are still being processed', () => {
    const { hasSpinner, text } = renderSummary('InProgress', 5, 10);
    expect(hasSpinner).toBe(false);
    expect(text).toContain('50%');
  });

  it.each<DeployResultStatus>(['Succeeded', 'SucceededPartial', 'Failed', 'Canceled'])(
    'stops the spinner once the deployment is %s',
    (status) => {
      const { hasSpinner, text } = renderSummary(status, 17, 17);
      expect(hasSpinner).toBe(false);
      expect(text).toContain('100%');
    },
  );
});
