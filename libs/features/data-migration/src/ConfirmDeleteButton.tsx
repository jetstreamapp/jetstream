import { useEffect, useState } from 'react';

const CONFIRM_TIMEOUT_MS = 4000;

interface ConfirmDeleteButtonProps {
  /** What is deleted, for the accessible name: "Delete <itemName>" */
  itemName: string;
  title?: string;
  disabled?: boolean;
  /** `onDelete` asks for confirmation itself, so the button does not */
  skipConfirm?: boolean;
  onDelete: () => void;
}

/** A delete that takes two clicks, unless its owner asks: the first turns the button into "Are you sure?", the second deletes */
export const ConfirmDeleteButton = ({ itemName, title, disabled, skipConfirm, onDelete }: ConfirmDeleteButtonProps) => {
  const [confirming, setConfirming] = useState(false);

  // An unanswered question goes away, so a later stray click cannot delete
  useEffect(() => {
    if (!confirming) {
      return;
    }
    const timeout = setTimeout(() => setConfirming(false), CONFIRM_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [confirming]);

  return (
    <button
      className={confirming ? 'slds-button slds-button_destructive' : 'slds-button slds-button_text-destructive'}
      disabled={disabled}
      title={title}
      aria-label={confirming ? `Are you sure? Delete ${itemName}` : `Delete ${itemName}`}
      onBlur={() => setConfirming(false)}
      onClick={() => {
        if (skipConfirm || confirming) {
          setConfirming(false);
          onDelete();
        } else {
          setConfirming(true);
        }
      }}
    >
      {confirming ? 'Are you sure?' : 'Delete'}
    </button>
  );
};
