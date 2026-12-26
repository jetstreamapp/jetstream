import { useId, useState } from 'react';

function getDescribedBy(labelHelpId = '', helpTextId = '', errorMessageId = '') {
  return [labelHelpId || '', helpTextId || '', errorMessageId || ''].join(' ').trim();
}

/**
 * Returns all the ids and aria described by that a form may need
 * @param idPrefix
 */
export function useFormIds(idPrefix?: string) {
  const generatedId = useId();
  const [_idPrefix] = useState(idPrefix || generatedId);
  const [formId] = useState(`${_idPrefix}-form`);
  const [labelHelpId] = useState(`${_idPrefix}-label-help-text`);
  const [helpTextId] = useState(`${_idPrefix}-help-text`);
  const [errorMessageId] = useState(`${_idPrefix}-error-message`);
  const [legendId] = useState(`${_idPrefix}-legend`);
  const [ariaDescribedbyText] = useState(getDescribedBy(labelHelpId, helpTextId, errorMessageId));

  return {
    formId,
    legendId,
    ariaDescribedbyText,
    labelHelpId,
    helpTextId,
    errorMessageId,
  };
}
