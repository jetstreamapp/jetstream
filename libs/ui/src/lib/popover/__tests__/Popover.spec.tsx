// Mock the app state module to prevent HTTP requests during module initialization.
// The Popover imports Tooltip from the ui barrel index which transitively loads
// NotSeeingRecentMetadataPopover and UserFeedbackPopover, both of which import from
// @jetstream/ui/app-state. That module calls fetchUserProfile() at init time, which
// fails in the test environment and causes an unhandled rejection.
vi.mock('@jetstream/ui/app-state', () => ({
  fromAppState: {},
}));

import { axeScan } from '@jetstream/test-utils';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Fragment, useRef, useState } from 'react';
import Modal from '../../modal/Modal';
import { Tooltip } from '../../widgets/Tooltip';
import { Popover } from '../Popover';
import { PopoverReturnFocusContext } from '../PopoverReturnFocusContext';

/** A popover living inside a modal — the Escape ownership case the layer hook exists for. */
function PopoverInModalHarness() {
  const [isModalOpen, setIsModalOpen] = useState(true);
  return (
    <Fragment>
      {isModalOpen && (
        <Modal header="Host modal" onClose={() => setIsModalOpen(false)}>
          <Popover header={<h2>Popover title</h2>} content={<span>Popover body</span>}>
            Open Popover
          </Popover>
        </Modal>
      )}
    </Fragment>
  );
}

/** Renders children under a return-focus override pointing at a separate "Return target" button. */
function ReturnFocusOverrideHarness({ children }: { children: React.ReactNode }) {
  const returnTargetRef = useRef<HTMLButtonElement>(null);
  return (
    <Fragment>
      <button type="button" ref={returnTargetRef}>
        Return target
      </button>
      <PopoverReturnFocusContext.Provider value={returnTargetRef}>{children}</PopoverReturnFocusContext.Provider>
    </Fragment>
  );
}

/** A full press: keydown then keyup, the way a Modal (which closes on keyup) would experience it. */
function pressEscape(target: Element) {
  fireEvent.keyDown(target, { key: 'Escape' });
  fireEvent.keyUp(target, { key: 'Escape' });
}

async function openPopover(triggerName = 'Open Popover') {
  const trigger = screen.getByRole('button', { name: triggerName });
  trigger.focus();
  await act(async () => {
    fireEvent.click(trigger);
  });
  // The popover's own close button ("Close dialog") is unique to it — a hosting Modal's is titled "Close"
  await waitFor(() => {
    expect(screen.getByTitle('Close dialog')).toBeTruthy();
  });
  return trigger;
}

describe('Popover', () => {
  test('renders the trigger children', () => {
    render(<Popover content={<span>Popover body</span>}>Open Popover</Popover>);

    expect(screen.getByText('Open Popover')).toBeTruthy();
  });

  test('popover content is not visible when closed', () => {
    render(<Popover content={<span>Popover body</span>}>Open Popover</Popover>);

    expect(screen.queryByText('Popover body')).toBeNull();
  });

  test('clicking the trigger opens the popover', async () => {
    render(<Popover content={<span>Popover body</span>}>Open Popover</Popover>);

    const triggerButton = screen.getByText('Open Popover');
    await act(async () => {
      fireEvent.click(triggerButton);
    });

    await waitFor(() => {
      expect(screen.getByText('Popover body')).toBeTruthy();
    });
  });

  test('clicking the close dialog button closes the popover', async () => {
    render(<Popover content={<span>Popover body</span>}>Open Popover</Popover>);

    const triggerButton = screen.getByText('Open Popover');
    await act(async () => {
      fireEvent.click(triggerButton);
    });

    await waitFor(() => {
      expect(screen.getByText('Popover body')).toBeTruthy();
    });

    const closeButton = screen.getByTitle('Close dialog');
    await act(async () => {
      fireEvent.click(closeButton);
    });

    await waitFor(() => {
      expect(screen.queryByText('Popover body')).toBeNull();
    });
  });

  test('onChange is called with true when opened', async () => {
    const handleChange = vi.fn();
    render(
      <Popover content={<span>Popover body</span>} onChange={handleChange}>
        Open Popover
      </Popover>,
    );

    const triggerButton = screen.getByText('Open Popover');
    await act(async () => {
      fireEvent.click(triggerButton);
    });

    await waitFor(() => {
      expect(handleChange).toHaveBeenCalledWith(true);
    });
  });

  test('popover content is hidden after clicking the close button', async () => {
    render(<Popover content={<span>Popover body</span>}>Open Popover</Popover>);

    await act(async () => {
      fireEvent.click(screen.getByText('Open Popover'));
    });

    await waitFor(() => {
      expect(screen.getByText('Popover body')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByTitle('Close dialog'));
    });

    await waitFor(() => {
      expect(screen.queryByText('Popover body')).toBeNull();
    });
  });

  test('has no axe violations while open', async () => {
    const { baseElement } = render(
      <Popover header={<h2>Popover title</h2>} content={<span>Popover body</span>}>
        Open Popover
      </Popover>,
    );
    await openPopover();

    const results = await axeScan(baseElement);
    expect(results.violations).toEqual([]);
  });

  test('names the dialog from its header via aria-labelledby', async () => {
    render(
      <Popover header={<h2>Popover title</h2>} content={<span>Popover body</span>}>
        Open Popover
      </Popover>,
    );
    await openPopover();

    const dialog = screen.getByRole('dialog', { name: 'Popover title' });
    const headerContainer = screen.getByText('Popover title').parentElement;
    expect(dialog.getAttribute('aria-labelledby')).toBe(headerContainer?.id);
    expect(headerContainer?.id).toBeTruthy();
  });

  test('leaves aria-labelledby off when there is no header so panelProps aria-label can name it', async () => {
    render(
      <Popover content={<span>Popover body</span>} panelProps={{ 'aria-label': 'Filters' }}>
        Open Popover
      </Popover>,
    );
    await openPopover();

    const dialog = screen.getByRole('dialog', { name: 'Filters' });
    expect(dialog.hasAttribute('aria-labelledby')).toBe(false);
  });

  test('returns focus to the trigger when closed with the close button', async () => {
    render(<Popover content={<span>Popover body</span>}>Open Popover</Popover>);
    const trigger = await openPopover();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle('Close dialog')));

    await act(async () => {
      fireEvent.click(screen.getByTitle('Close dialog'));
    });

    await waitFor(() => expect(screen.queryByText('Popover body')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  test('closes on Escape and returns focus to the trigger', async () => {
    const handleChange = vi.fn();
    render(
      <Popover content={<span>Popover body</span>} onChange={handleChange}>
        Open Popover
      </Popover>,
    );
    const trigger = await openPopover();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle('Close dialog')));

    pressEscape(screen.getByTitle('Close dialog'));

    await waitFor(() => expect(screen.queryByText('Popover body')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(handleChange).toHaveBeenLastCalledWith(false);
  });

  test('trapFocus keeps Tab cycling inside the popover', async () => {
    render(
      <Fragment>
        <Popover
          trapFocus
          content={
            <Fragment>
              <button type="button">First</button>
              <button type="button">Second</button>
            </Fragment>
          }
        >
          Open Popover
        </Popover>
        <button type="button">Outside</button>
      </Fragment>,
    );
    await openPopover();
    const dialog = screen.getByRole('dialog');
    const closeButton = screen.getByTitle('Close dialog');
    const firstButton = screen.getByRole('button', { name: 'First' });
    const secondButton = screen.getByRole('button', { name: 'Second' });
    await waitFor(() => expect(document.activeElement).toBe(closeButton));

    await userEvent.tab();
    await waitFor(() => expect(document.activeElement).toBe(firstButton));

    await userEvent.tab();
    await waitFor(() => expect(document.activeElement).toBe(secondButton));

    // Past the last tabbable: focus wraps to the first one instead of leaving the popover
    await userEvent.tab();
    await waitFor(() => expect(document.activeElement).toBe(closeButton));

    // And backwards from the first tabbable wraps to the last one
    await userEvent.tab({ shift: true });
    await waitFor(() => expect(document.activeElement).toBe(secondButton));

    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  test('without trapFocus, Tab past the last element leaves the popover and closes it', async () => {
    render(
      <Fragment>
        <Popover content={<button type="button">Only</button>}>Open Popover</Popover>
        <button type="button">Outside</button>
      </Fragment>,
    );
    await openPopover();
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle('Close dialog')));

    await userEvent.tab();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Only' })));

    await userEvent.tab();

    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(false));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('Escape inside a popover hosted by a Modal closes only the popover; the next Escape closes the modal', async () => {
    render(<PopoverInModalHarness />);
    expect(screen.getByRole('dialog', { name: 'Host modal' })).toBeTruthy();
    await openPopover();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle('Close dialog')));

    pressEscape(screen.getByTitle('Close dialog'));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Popover title' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Host modal' })).toBeTruthy();

    pressEscape(screen.getByRole('button', { name: 'Open Popover' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Host modal' })).toBeNull());
  });

  test('Escape with a tooltip open inside the popover closes only the tooltip', async () => {
    render(
      <Popover
        content={
          <Tooltip content="Helpful hint">
            <button type="button">Hint trigger</button>
          </Tooltip>
        }
      >
        Open Popover
      </Popover>,
    );
    await openPopover();
    // The popover's focus manager can move focus after it opens, which closes a tooltip that opened on focus
    // (focusout), so keep focusing the trigger until the tooltip stays open
    await waitFor(() => {
      screen.getByRole('button', { name: 'Hint trigger' }).focus();
      expect(screen.getByRole('tooltip')).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Hint trigger' }));
    });

    pressEscape(screen.getByRole('button', { name: 'Hint trigger' }));

    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(screen.getByTitle('Close dialog')).toBeTruthy();

    pressEscape(screen.getByRole('button', { name: 'Hint trigger' }));

    await waitFor(() => expect(screen.queryByTitle('Close dialog')).toBeNull());
  });

  test('with codeEditorEscapeLeavesEditor, Escape inside a code editor leaves the popover open and the next Escape closes it', async () => {
    render(
      <Popover
        codeEditorEscapeLeavesEditor
        content={
          <div className="monaco-editor">
            <textarea aria-label="Query editor" />
          </div>
        }
      >
        Open Popover
      </Popover>,
    );
    await openPopover();
    const editorInput = screen.getByRole('textbox', { name: 'Query editor' });

    pressEscape(editorInput);

    expect(screen.getByTitle('Close dialog')).toBeTruthy();

    pressEscape(screen.getByTitle('Close dialog'));

    await waitFor(() => expect(screen.queryByTitle('Close dialog')).toBeNull());
  });

  describe('PopoverReturnFocusContext', () => {
    test('returns focus to the override target instead of the trigger', async () => {
      render(
        <ReturnFocusOverrideHarness>
          <Popover content={<span>Popover body</span>}>Open Popover</Popover>
        </ReturnFocusOverrideHarness>,
      );
      await openPopover();
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle('Close dialog')));

      await act(async () => {
        fireEvent.click(screen.getByTitle('Close dialog'));
      });

      await waitFor(() => expect(screen.queryByText('Popover body')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Return target' })));
    });

    test('a popover nested in the panel returns focus to its own trigger', async () => {
      render(
        <ReturnFocusOverrideHarness>
          <Popover content={<Popover content={<span>Inner body</span>}>Open Inner</Popover>}>Open Popover</Popover>
        </ReturnFocusOverrideHarness>,
      );
      await openPopover();
      const innerTrigger = screen.getByRole('button', { name: 'Open Inner' });
      innerTrigger.focus();
      await act(async () => {
        fireEvent.click(innerTrigger);
      });
      await waitFor(() => expect(screen.getByText('Inner body')).toBeTruthy());

      const innerCloseButton = screen.getAllByTitle('Close dialog').at(-1) as HTMLElement;
      await act(async () => {
        fireEvent.click(innerCloseButton);
      });

      await waitFor(() => expect(screen.queryByText('Inner body')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(innerTrigger));
    });

    test('a popover inside a Modal returns focus to its own trigger', async () => {
      render(
        <ReturnFocusOverrideHarness>
          <Modal header="Host modal" onClose={vi.fn()}>
            <Popover content={<span>Popover body</span>}>Open Popover</Popover>
          </Modal>
        </ReturnFocusOverrideHarness>,
      );
      const trigger = await openPopover();
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle('Close dialog')));

      await act(async () => {
        fireEvent.click(screen.getByTitle('Close dialog'));
      });

      await waitFor(() => expect(screen.queryByText('Popover body')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    });
  });
});
