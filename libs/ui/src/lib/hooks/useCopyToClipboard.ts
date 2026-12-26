import copyToClipboard from 'copy-to-clipboard';
import { useEffect, useState } from 'react';

/**
 * Copies text and reports success for `successDurationMs`, so the caller can show a confirmation that then goes away.
 *
 * Uses `copy-to-clipboard` because `navigator.clipboard` is blocked in the Salesforce canvas iframe.
 */
export function useCopyToClipboard(text: string, successDurationMs: number): [isCopied: boolean, copy: () => void] {
  const [isCopied, setIsCopied] = useState(false);

  useEffect(() => {
    if (!isCopied) {
      return;
    }
    const timeoutId = setTimeout(() => setIsCopied(false), successDurationMs);
    return () => clearTimeout(timeoutId);
  }, [isCopied, successDurationMs]);

  return [isCopied, () => setIsCopied(copyToClipboard(text))];
}
