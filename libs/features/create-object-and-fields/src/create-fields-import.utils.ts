import { ensureBoolean } from '@jetstream/shared/utils';
import { FieldValues, allFields, ensureValidSecondaryType, ensureValidType, fieldDefinitions } from '@jetstream/ui-core';

const DELETE_CONSTRAINTS = ['SetNull', 'Cascade', 'Restrict'];

/**
 * Convert one row of an import file to field values.
 * CSV cells are always strings, but Excel cells can also be numbers, booleans, or dates.
 *
 * @param row Cell values by lowercase field name
 */
export function getFieldValuesFromImportRow(row: Record<string, any>): FieldValues {
  return allFields.reduce((output, field) => {
    let value = row[field.toLowerCase()];
    if (fieldDefinitions[field].type === 'checkbox') {
      value = ensureBoolean(value);
    } else if (field === 'writeRequiresMasterRead') {
      value = value == null || value === '' ? value : String(ensureBoolean(value));
    } else if (field !== 'defaultValue' || typeof value !== 'boolean') {
      // A boolean default value is what the editor uses for checkbox fields
      value = getCellText(value);
    }
    if (field === 'type') {
      value = ensureValidType(value);
    }
    if (field === 'deleteConstraint' && value) {
      value = DELETE_CONSTRAINTS.includes(value) ? value : 'SetNull';
    }
    if (field === 'secondaryType') {
      value = ensureValidSecondaryType(value);
    }
    output[field] = {
      value,
      touched: true,
      isValid: true,
      errorMessage: null,
    };
    return output;
  }, {} as FieldValues);
}

function getCellText(value: unknown) {
  if (value == null) {
    return value;
  }
  if (value instanceof Date) {
    // Excel dates without a time are midnight UTC
    return Number.isNaN(value.getTime()) ? '' : value.toISOString().replace('T00:00:00.000Z', '');
  }
  return String(value);
}
