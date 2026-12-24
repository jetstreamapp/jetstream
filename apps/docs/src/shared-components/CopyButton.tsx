import { useEffect, useState } from 'react';

const COPIED_MESSAGE_DURATION_MS = 2000;

/** Copies text to the clipboard and confirms it on the button itself */
export const CopyButton = ({ text, label }: { text: string; label: string }) => {
  const [didCopy, setDidCopy] = useState(false);

  useEffect(() => {
    if (!didCopy) {
      return;
    }
    const timeout = setTimeout(() => setDidCopy(false), COPIED_MESSAGE_DURATION_MS);
    return () => clearTimeout(timeout);
  }, [didCopy]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setDidCopy(true);
    } catch {
      // The text stays on the page to be selected and copied by hand
    }
  }

  return (
    <button type="button" className="button button--sm button--secondary" onClick={handleCopy}>
      <span aria-live="polite">{didCopy ? 'Copied' : label}</span>
    </button>
  );
};
