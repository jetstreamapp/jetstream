import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OutsideClickHandler } from '../OutsideClickHandler';

function press(downTarget: Element, upTarget = downTarget) {
  fireEvent.mouseDown(downTarget);
  fireEvent.mouseUp(upTarget);
}

function Harness({ onOutsideClick, disabled }: { onOutsideClick: () => void; disabled?: boolean }) {
  return (
    <div>
      <OutsideClickHandler onOutsideClick={onOutsideClick} disabled={disabled}>
        <button>inside</button>
      </OutsideClickHandler>
      <button onMouseDown={(event) => event.stopPropagation()} onMouseUp={(event) => event.stopPropagation()}>
        outside
      </button>
    </div>
  );
}

describe('OutsideClickHandler', () => {
  it('fires only for presses that start and end outside', () => {
    const onOutsideClick = vi.fn();
    render(<Harness onOutsideClick={onOutsideClick} />);
    const inside = screen.getByText('inside');
    const outside = screen.getByText('outside');

    press(inside);
    press(inside, outside);
    press(outside, inside);
    expect(onOutsideClick).not.toHaveBeenCalled();

    // Fires even though the target stops propagation, because the listeners capture
    press(outside);
    expect(onOutsideClick).toHaveBeenCalledTimes(1);
  });

  it('treats the additional parent as inside', () => {
    const portalContainer = document.createElement('div');
    const portalChild = portalContainer.appendChild(document.createElement('span'));
    document.body.appendChild(portalContainer);
    const onOutsideClick = vi.fn();
    render(<OutsideClickHandler onOutsideClick={onOutsideClick} additionalParentRef={portalContainer} />);

    press(portalChild);
    expect(onOutsideClick).not.toHaveBeenCalled();
    portalContainer.remove();
  });

  it('stops listening when disabled or unmounted', () => {
    const onOutsideClick = vi.fn();
    const { rerender, unmount } = render(<Harness onOutsideClick={onOutsideClick} />);

    rerender(<Harness onOutsideClick={onOutsideClick} disabled />);
    press(screen.getByText('outside'));
    expect(onOutsideClick).not.toHaveBeenCalled();

    rerender(<Harness onOutsideClick={onOutsideClick} />);
    fireEvent.mouseDown(screen.getByText('outside'));
    unmount();
    fireEvent.mouseUp(document.body);
    press(document.body);
    expect(onOutsideClick).not.toHaveBeenCalled();
  });
});
