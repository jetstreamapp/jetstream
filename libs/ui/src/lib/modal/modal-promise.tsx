import { ComponentType, FunctionComponent, useEffect, useState } from 'react';

/** Props that `ModalPromiseContainer` passes to every component opened through `createModalPromise` */
export interface ModalPromiseProps<Resolve, Reject = Resolve> {
  isOpen: boolean;
  onResolve: (value?: Resolve) => void;
  onReject: (reason?: Reject) => void;
}

interface ModalInstance {
  id: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Component: ComponentType<any>;
  props: object;
  status: 'opening' | 'open' | 'closing';
}

type ShowModal = (Component: ModalInstance['Component'], props: object) => Promise<unknown>;

/** Set while a `ModalPromiseContainer` is mounted, which is what lets a modal be opened from outside of React */
let activeShowModal: ShowModal | null = null;
let nextInstanceId = 0;

/**
 * Wraps a modal component in a function that opens it and returns a promise, which settles when the component calls
 * `onResolve` or `onReject`.
 *
 * Throws if there is no mounted `ModalPromiseContainer` to render the modal.
 */
export function createModalPromise<Props extends ModalPromiseProps<Resolve, Reject>, Resolve, Reject = Resolve>(
  Component: ComponentType<Props>,
) {
  return (props: Omit<Props, keyof ModalPromiseProps<Resolve, Reject>>): Promise<Resolve> => {
    if (!activeShowModal) {
      throw new Error('Unable to open the modal because ModalPromiseContainer is not mounted');
    }
    return activeShowModal(Component, props) as Promise<Resolve>;
  };
}

/**
 * Renders the modals opened through `createModalPromise`. Mount exactly one near the root of the app.
 *
 * Promises that are still pending when the container unmounts never settle.
 */
export const ModalPromiseContainer: FunctionComponent = () => {
  const [instances, setInstances] = useState<ModalInstance[]>([]);

  useEffect(() => {
    const showModal: ShowModal = (Component, props) =>
      new Promise((resolve, reject) => {
        const id = nextInstanceId++;

        /** The component renders once with `isOpen: false` before it is removed */
        function close() {
          setInstances((current) => current.map((instance) => (instance.id === id ? { ...instance, status: 'closing' } : instance)));
          setTimeout(() => setInstances((current) => current.filter((instance) => instance.id !== id)));
        }

        const instanceProps = {
          ...props,
          onResolve: (value: unknown) => {
            close();
            resolve(value);
          },
          onReject: (reason: unknown) => {
            close();
            reject(reason);
          },
        };

        setInstances((current) => [{ id, Component, props: instanceProps, status: 'opening' }, ...current]);
        // Opened in a later task so that the click that triggered the modal cannot also reach its dismiss listeners
        setTimeout(() =>
          setInstances((current) =>
            current.map((instance) => (instance.id === id && instance.status === 'opening' ? { ...instance, status: 'open' } : instance)),
          ),
        );
      });

    activeShowModal = showModal;

    return () => {
      // A newer container may have already taken over
      if (activeShowModal === showModal) {
        activeShowModal = null;
      }
    };
  }, []);

  return instances.map(({ id, Component, props, status }) => <Component key={id} {...props} isOpen={status === 'open'} />);
};
