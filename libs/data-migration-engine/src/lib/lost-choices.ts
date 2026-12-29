import type { EngineContext } from './context';
import { getDescribe } from './context';
import { getNameField, isFieldExcluded } from './plan';
import { getObjectSettings } from './recipe';
import { getHiddenFields } from './resolve';
import type { LostChoice } from './types';

/**
 * Takes the names out of choices that no longer apply when the settings mask or exclude them, like it is done for
 * records and references. The name of the target record goes with it: it is most often the same record, so it would give
 * the masked name away. The Ids are left to tell which one it was. A choice with nothing to hide is returned as it is.
 */
export function createLostChoiceHider(context: EngineContext) {
  const hiddenObjects = new Map<string, Promise<boolean>>();

  async function isNameHidden(sobject: string) {
    if (sobject === 'Unknown') {
      return false;
    }
    const { hidden, isNameHidden: isTargetNameHidden } = await getHiddenFields(context, sobject);
    if (isTargetNameHidden || hidden.has('Name') || hidden.has('DeveloperName')) {
      return true;
    }
    const settings = getObjectSettings(context.recipe, sobject);
    if (!hidden.size && settings.fields.mode !== 'only' && !settings.fields.names.length) {
      return false;
    }
    const describe = await getDescribe(context, 'source', sobject);
    const nameField = describe && getNameField(describe);
    return !!nameField && (hidden.has(nameField) || isFieldExcluded(settings, nameField));
  }

  return async (choice: LostChoice): Promise<LostChoice> => {
    const { kind, sobject, sourceId = '', name, targetLabel } = choice;
    // The name of a fixed record is that of the field it was chosen for
    if (kind === 'fixed' || (name === sourceId && targetLabel === undefined)) {
      return choice;
    }
    if (!hiddenObjects.has(sobject)) {
      hiddenObjects.set(sobject, isNameHidden(sobject));
    }
    return (await hiddenObjects.get(sobject)) ? { ...choice, name: sourceId, targetLabel: undefined } : choice;
  };
}
