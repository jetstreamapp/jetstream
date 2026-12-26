import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createModalPromise, ModalPromiseContainer, ModalPromiseProps } from '../modal-promise';

interface TestModalProps extends ModalPromiseProps<string, Error> {
  label: string;
  onRender?: (isOpen: boolean) => void;
}

const REJECT_REASON = new Error('rejected');

function TestModal({ isOpen, label, onRender, onResolve, onReject }: TestModalProps) {
  const [value, setValue] = useState('');
  onRender?.(isOpen);

  if (!isOpen) {
    return <div data-testid={`closed-${label}`} />;
  }
  return (
    <div role="dialog" aria-label={label}>
      <input aria-label={`${label} value`} value={value} onChange={(event) => setValue(event.target.value)} />
      <button onClick={() => onResolve(value || label)}>Resolve {label}</button>
      <button onClick={() => onReject(REJECT_REASON)}>Reject {label}</button>
    </div>
  );
}

const openTestModal = createModalPromise<TestModalProps, string, Error>(TestModal);

async function openModal(label: string, onRender?: TestModalProps['onRender']) {
  let result!: Promise<string>;
  act(() => {
    result = openTestModal({ label, onRender });
  });
  await screen.findByRole('dialog', { name: label });
  // Wrapped so that awaiting this function does not also await the modal
  return { result };
}

describe('createModalPromise', () => {
  it('resolves with the value and removes the modal', async () => {
    render(<ModalPromiseContainer />);
    const { result } = await openModal('one');

    fireEvent.click(screen.getByRole('button', { name: 'Resolve one' }));

    await expect(result).resolves.toBe('one');
    await waitFor(() => expect(screen.queryByTestId('closed-one')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('rejects with the reason and removes the modal', async () => {
    render(<ModalPromiseContainer />);
    const { result } = await openModal('one');
    const rejection = expect(result).rejects.toBe(REJECT_REASON);

    fireEvent.click(screen.getByRole('button', { name: 'Reject one' }));

    await rejection;
    await waitFor(() => expect(screen.queryByTestId('closed-one')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders the component closed before it opens and again before it is removed', async () => {
    const onRender = vi.fn();
    render(<ModalPromiseContainer />);
    const { result } = await openModal('one', onRender);
    fireEvent.click(screen.getByRole('button', { name: 'Resolve one' }));
    await result;
    await waitFor(() => expect(screen.queryByTestId('closed-one')).toBeNull());

    const isOpenChanges = onRender.mock.calls
      .map(([isOpen]) => isOpen)
      .filter((isOpen, i, allValues) => i === 0 || isOpen !== allValues[i - 1]);
    expect(isOpenChanges).toEqual([false, true, false]);
  });

  it('settles several open modals independently and keeps their state', async () => {
    render(<ModalPromiseContainer />);
    const first = await openModal('one');
    fireEvent.change(screen.getByLabelText('one value'), { target: { value: 'typed' } });
    const second = await openModal('two');

    fireEvent.click(screen.getByRole('button', { name: 'Resolve two' }));
    await expect(second.result).resolves.toBe('two');
    await waitFor(() => expect(screen.queryByTestId('closed-two')).toBeNull());

    expect(screen.getByRole('dialog', { name: 'one' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resolve one' }));
    await expect(first.result).resolves.toBe('typed');
  });

  it('opens a single modal under StrictMode', async () => {
    render(
      <StrictMode>
        <ModalPromiseContainer />
      </StrictMode>,
    );
    const { result } = await openModal('one');

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Resolve one' }));
    await expect(result).resolves.toBe('one');
  });

  it('throws before a container is mounted and after it unmounts', () => {
    expect(() => openTestModal({ label: 'one' })).toThrow('ModalPromiseContainer is not mounted');

    const { unmount } = render(<ModalPromiseContainer />);
    unmount();

    expect(() => openTestModal({ label: 'one' })).toThrow('ModalPromiseContainer is not mounted');
  });

  it('keeps working when a replacement container mounts before the previous one unmounts', async () => {
    const previous = render(<ModalPromiseContainer />);
    render(<ModalPromiseContainer />);
    previous.unmount();

    const { result } = await openModal('one');
    fireEvent.click(screen.getByRole('button', { name: 'Resolve one' }));
    await expect(result).resolves.toBe('one');
  });
});
