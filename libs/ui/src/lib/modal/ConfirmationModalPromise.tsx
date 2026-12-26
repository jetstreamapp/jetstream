import { Fragment, FunctionComponent } from 'react';
import Modal, { ModalProps } from './Modal';
import { createModalPromise, ModalPromiseProps } from './modal-promise';

type CommonModalProps = Pick<ModalProps, 'header' | 'tagline' | 'closeOnEsc' | 'closeOnBackdropClick' | 'size'> &
  ModalPromiseProps<boolean, never>;

export interface ConfirmationModalProps extends CommonModalProps {
  isOpen: boolean;
  content: React.ReactNode;
  confirm?: React.ReactNode;
  cancel?: React.ReactNode;
  onResolve: (result?: boolean) => void;
}
const ConfirmationModal: FunctionComponent<ConfirmationModalProps> = ({
  isOpen,
  header = 'Are you sure?',
  tagline,
  content,
  confirm = 'Continue',
  cancel = 'Cancel',
  closeOnEsc = true,
  closeOnBackdropClick = true,
  size,
  onResolve,
}) => {
  if (!isOpen) {
    return null;
  }

  return (
    <Modal
      testId="confirmation-modal"
      header={header}
      tagline={tagline}
      closeOnEsc={closeOnEsc}
      closeOnBackdropClick={closeOnBackdropClick}
      size={size}
      footer={
        <Fragment>
          <button className="slds-button slds-button_neutral" onClick={() => onResolve(false)}>
            {cancel}
          </button>
          <button className="slds-button slds-button_brand" onClick={() => onResolve(true)}>
            {confirm}
          </button>
        </Fragment>
      }
      onClose={() => onResolve(false)}
    >
      <div>{content}</div>
    </Modal>
  );
};

export const ConfirmationModalPromise = createModalPromise<ConfirmationModalProps, boolean, never>(ConfirmationModal);
