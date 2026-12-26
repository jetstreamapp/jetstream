import { Maybe } from '@jetstream/types';
import React, { Component } from 'react';

export interface OutsideClickHandlerProps {
  className?: string;
  disabled?: boolean;
  useCapture?: boolean;
  display?: 'block' | 'flex' | 'inline' | 'inline-block' | 'contents';
  /**
   * If some items are in a portal, then provide a ref to the portal container
   * and it will be considered for a valid click without firing onOutsideClick().
   */
  additionalParentRef?: Maybe<HTMLElement>;
  onOutsideClick: (event: MouseEvent) => void;
  children?: React.ReactNode;
}

/** Listens on the document and returns a function that stops listening */
function addDocumentListener(eventName: 'mousedown' | 'mouseup', listener: (event: MouseEvent) => void, capture?: boolean) {
  document.addEventListener(eventName, listener, { capture });
  return () => document.removeEventListener(eventName, listener, { capture });
}

// Copied / inspired:
// https://github.com/airbnb/react-outside-click-handler/blob/master/src/OutsideClickHandler.jsx
export class OutsideClickHandler extends Component<OutsideClickHandlerProps, never> {
  static defaultProps = { useCapture: true, display: 'block' };
  removeMouseDown?: (() => void) | null;
  removeMouseUp?: (() => void) | null;
  childNode: HTMLElement | null = null;

  constructor(props: OutsideClickHandlerProps) {
    super(props);
    this.onMouseDown = this.onMouseDown.bind(this);
    this.onMouseUp = this.onMouseUp.bind(this);
  }

  componentDidMount() {
    const { disabled, useCapture } = this.props;

    if (!disabled) {
      this.addMouseDownEventListener(useCapture);
    }
  }

  componentDidUpdate({ disabled: prevDisabled }: OutsideClickHandlerProps) {
    const { disabled, useCapture } = this.props;
    if (prevDisabled !== disabled) {
      if (disabled) {
        this.removeEventListeners();
      } else {
        this.addMouseDownEventListener(useCapture);
      }
    }
  }

  componentWillUnmount() {
    this.removeEventListeners();
  }

  isInside = (target: EventTarget | null) => {
    const node = target as Node | null;
    return !!this.childNode?.contains(node) || !!this.props.additionalParentRef?.contains(node);
  };

  onMouseDown = (event: MouseEvent) => {
    const { useCapture } = this.props;

    if (!this.isInside(event.target)) {
      if (this.removeMouseUp) {
        this.removeMouseUp();
        this.removeMouseUp = null;
      }
      this.removeMouseUp = addDocumentListener('mouseup', this.onMouseUp, useCapture);
    }
  };

  // Use mousedown/mouseup to enforce that clicks remain outside the root's
  // descendant tree, even when dragged. This should also get triggered on
  // touch devices.
  onMouseUp = (event: MouseEvent) => {
    const { onOutsideClick } = this.props;

    const isDescendantOfRoot = this.isInside(event.target);
    if (this.removeMouseUp) {
      this.removeMouseUp();
      this.removeMouseUp = null;
    }

    if (!isDescendantOfRoot) {
      onOutsideClick(event);
    }
  };

  setChildNodeRef = (ref: HTMLElement | null) => {
    this.childNode = ref;
  };

  addMouseDownEventListener = (useCapture?: boolean) => {
    this.removeMouseDown = addDocumentListener('mousedown', this.onMouseDown, useCapture);
  };

  removeEventListeners = () => {
    if (this.removeMouseDown) this.removeMouseDown();
    if (this.removeMouseUp) this.removeMouseUp();
  };

  render() {
    const { className, display, children } = this.props;
    return (
      <div ref={this.setChildNodeRef} style={{ display }} className={className}>
        {children}
      </div>
    );
  }
}

export default OutsideClickHandler;
