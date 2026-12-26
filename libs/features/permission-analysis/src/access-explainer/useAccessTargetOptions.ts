import {
  AccessTargetOption,
  getPermissionableSobjects,
  getPermissionsSobjectFilter,
  loadSetupEntityOptions,
  loadSystemPermissionOptions,
  PermissionableSobjects,
} from '@jetstream/feature/analysis-shared';
import { useCachedMetadataUpdates } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { isOptionQuestionType, OptionQuestionType, QuestionType } from './access-explainer-ui.utils';

type OptionsResult = { options: AccessTargetOption[]; errorMessage?: string };

/**
 * Loads the pick list for the selected question type once and keeps it while the page is open.
 * A failed load is retried the next time its type is selected.
 */
export function useAccessTargetOptions(selectedOrg: SalesforceOrgUi, type: QuestionType) {
  const [resultsByType, setResultsByType] = useState<Partial<Record<OptionQuestionType, OptionsResult>>>({});
  const result = isOptionQuestionType(type) ? resultsByType[type] : undefined;
  const needsLoad = isOptionQuestionType(type) && !result;

  // Leaving a type drops its failed result, so coming back to it loads again
  useEffect(() => {
    return () => {
      if (isOptionQuestionType(type)) {
        setResultsByType((prior) => {
          if (!prior[type]?.errorMessage) {
            return prior;
          }
          const { [type]: _failed, ...rest } = prior;
          return rest;
        });
      }
    };
  }, [type]);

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

/**
 * Object picker filter from the org's permission allow-lists: object questions only list objects with
 * object permissions, field questions also list objects that only have field-level security.
 * Falls back to the name/CRUD heuristic until (or if) the allow-lists cannot be read.
 */
export function usePermissionableSobjectFilter(selectedOrg: SalesforceOrgUi, type: QuestionType) {
  // Keyed by org so a result loaded for the previous org is never applied to the new one
  const [loaded, setLoaded] = useState<{ orgId: string; permissionableSobjects: PermissionableSobjects | null } | null>(null);
  const permissionableSobjects = loaded?.orgId === selectedOrg.uniqueId ? loaded.permissionableSobjects : null;

  // A new object is not in the allow-list yet, so the picker would not list it
  useCachedMetadataUpdates({
    org: selectedOrg,
    getMetadata: () => (permissionableSobjects ? [{ type: 'describeGlobal', isTooling: false }] : []),
    onChanged: async () => {
      const result = await getPermissionableSobjects(selectedOrg);
      if (result) {
        setLoaded((prior) => (prior?.orgId === selectedOrg.uniqueId ? { orgId: prior.orgId, permissionableSobjects: result } : prior));
      }
    },
  });

  useEffect(() => {
    let isCurrent = true;
    getPermissionableSobjects(selectedOrg).then(
      (result) => isCurrent && setLoaded({ orgId: selectedOrg.uniqueId, permissionableSobjects: result }),
    );
    return () => {
      isCurrent = false;
    };
  }, [selectedOrg]);

  const getFilterForType = useCallback(
    (questionType: QuestionType) =>
      getPermissionsSobjectFilter(permissionableSobjects, questionType === 'object' ? 'object-permissions' : 'all'),
    [permissionableSobjects],
  );
  const filterFn = useMemo(() => getFilterForType(type), [getFilterForType, type]);
  // Remounts the picker when the filter changes to a different kind
  const filterKey = `${type === 'object' ? 'object-permissions' : 'all'}:${permissionableSobjects ? 'allow-list' : 'heuristic'}`;

  return { filterFn, filterKey, getFilterForType };
}
