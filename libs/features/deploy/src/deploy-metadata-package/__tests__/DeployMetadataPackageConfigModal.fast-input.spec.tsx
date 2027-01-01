import { DeployOptions, SalesforceOrgUi } from '@jetstream/types';
import { flushSync } from 'react-dom';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeployMetadataPackageConfigModal from '../DeployMetadataPackageConfigModal';

vi.mock('@jetstream/ui-core', () => ({ GroupScopedOrgsCombobox: () => null, OrgLabelBadge: () => null }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { salesforceOrgsState: atom([]) };
});

/** React throws "Maximum update depth exceeded" after 50 commits that each leave another render pending */
const KEYSTROKE_COUNT = 80;

const org = { uniqueId: 'org' } as SalesforceOrgUi;
const initialOptions: DeployOptions = { rollbackOnError: true, singlePackage: true, testLevel: 'RunSpecifiedTests', runTests: [] };

/**
 * Renders without testing-library because `act` flushes pending renders between events, which hides the problem:
 * text expanders and macros send input faster than React runs the renders that effects schedule.
 */
describe('DeployMetadataPackageConfigModal fast input', () => {
  let container: HTMLDivElement;
  let root: Root;
  const errors: unknown[] = [];

  function handleError(event: ErrorEvent) {
    errors.push(event.error);
    event.preventDefault();
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    errors.length = 0;
    window.addEventListener('error', handleError);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });

  afterEach(() => {
    root.unmount();
    container.remove();
    window.removeEventListener('error', handleError);
    vi.unstubAllGlobals();
  });

  it('accepts specified tests typed faster than React can render', async () => {
    const onSelection = vi.fn();
    flushSync(() =>
      root.render(
        <DeployMetadataPackageConfigModal
          selectedOrg={org}
          initialOptions={initialOptions}
          initialFile={new ArrayBuffer(1)}
          initialFilename="package.zip"
          initialFileContents={['package.xml']}
          onSelection={onSelection}
          onClose={vi.fn()}
          onDeploy={vi.fn()}
        />,
      ),
    );
    const textarea = await vi.waitFor(() => {
      const element = document.querySelector<HTMLTextAreaElement>('textarea#deploy-runTests');
      if (!element) {
        throw new Error('Specified tests input is not rendered');
      }
      return element;
    });
    // React ignores a value assigned through the element itself, so use the native setter
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;

    for (let i = 1; i <= KEYSTROKE_COUNT; i++) {
      setValue?.call(textarea, 'A'.repeat(i));
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }

    expect(errors).toEqual([]);
    expect(onSelection).toHaveBeenLastCalledWith(expect.objectContaining({ runTests: ['A'.repeat(KEYSTROKE_COUNT)] }));
  });
});
