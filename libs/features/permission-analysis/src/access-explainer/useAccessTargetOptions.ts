import { AccessTargetOption, loadSetupEntityOptions, loadSystemPermissionOptions } from '@jetstream/feature/analysis-shared';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { useEffect, useState } from 'react';
import { isOptionQuestionType, OptionQuestionType, QuestionType } from './access-explainer-ui.utils';

type OptionsResult = { options: AccessTargetOption[]; errorMessage?: string };

/** Loads the pick list for the selected question type once and keeps it while the page is open */
export function useAccessTargetOptions(selectedOrg: SalesforceOrgUi, type: QuestionType) {
  const [resultsByType, setResultsByType] = useState<Partial<Record<OptionQuestionType, OptionsResult>>>({});
  const result = isOptionQuestionType(type) ? resultsByType[type] : undefined;
  const needsLoad = isOptionQuestionType(type) && !result;

  useEffect(() => {
    if (!needsLoad || !isOptionQuestionType(type)) {
      return;
    }
    let isCurrent = true;
    const save = (optionsResult: OptionsResult) => isCurrent && setResultsByType((prior) => ({ ...prior, [type]: optionsResult }));
    (type === 'system-permission' ? loadSystemPermissionOptions(selectedOrg) : loadSetupEntityOptions(selectedOrg, type))
      .then((options) => save({ options }))
      .catch((ex) => save({ options: [], errorMessage: getErrorMessage(ex) }));
    return () => {
      isCurrent = false;
    };
  }, [selectedOrg, type, needsLoad]);

  return { options: result?.options ?? [], errorMessage: result?.errorMessage, loading: needsLoad };
}
