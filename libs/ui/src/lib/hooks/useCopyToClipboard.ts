import copyToClipboard from 'copy-to-clipboard';
import { useEffect, useState } from 'react';

/**
 * Copies text and reports success for `successDurationMs`, so the caller can show a confirmation that then goes away.
 *
 * Uses `copy-to-clipboard` because it falls back to `execCommand` where `navigator.clipboard` is blocked, such as the
 * Salesforce canvas iframe.
 */
export function useCopyToClipboard(text: string, successDurationMs: number): [isCopied: boolean, copy: () => Promise<void>] {
  const [isCopied, setIsCopied] = useState(false);

  useEffect(() => {
    if (!isCopied) {
      return;
    }
    const timeoutId = setTimeout(() => setIsCopied(false), successDurationMs);
    return () => clearTimeout(timeoutId);
  }, [isCopied, successDurationMs]);

  const copy = async () => {
    setIsCopied(await copyToClipboard(text));
  };

  return [isCopied, copy];
}
