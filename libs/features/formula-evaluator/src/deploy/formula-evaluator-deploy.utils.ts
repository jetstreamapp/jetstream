import { query } from '@jetstream/shared/data';
import { Field, Maybe, NullNumberBehavior, SalesforceOrgUi } from '@jetstream/types';
import {
  buildCustomFieldQuery,
  calculateFieldValidity,
  CustomFieldRecord,
  FieldValues,
  getInitialValues,
  getSecondaryTypeFromType,
} from '@jetstream/ui-core';

/**
 * The namespace and `__c` suffix are added back when the field is deployed.
 * Any other namespace is kept so that the name fails validation, fields from other packages cannot be modified.
 */
function getEditableFieldName(fieldApiName: string, orgNamespacePrefix: Maybe<string>): string {
  const fieldName = fieldApiName.replace(/__c$/i, '');
  const namespace = orgNamespacePrefix ? `${orgNamespacePrefix}__` : '';
  return namespace && fieldName.toLowerCase().startsWith(namespace.toLowerCase()) ? fieldName.slice(namespace.length) : fieldName;
}

export function getInitialFormulaField({
  selectedField,
  formula,
  numberNullBehavior,
  orgNamespacePrefix,
}: {
  selectedField: Maybe<Field>;
  formula: string;
  numberNullBehavior: NullNumberBehavior;
  orgNamespacePrefix: Maybe<string>;
}): { field: FieldValues; isValid: boolean } {
  const field = getInitialValues(0);
  field.type.value = 'Formula';
  field.formula.value = formula;
  field.formulaTreatBlanksAs.value = numberNullBehavior === 'BLANK' ? 'Blanks' : 'BlankAsZero';
  if (!selectedField) {
    return { field, isValid: false };
  }

  field.label.value = selectedField.label || '';
  field.fullName.value = getEditableFieldName(selectedField.name, orgNamespacePrefix);
  field.inlineHelpText.value = selectedField.inlineHelpText || '';
  field.secondaryType.value = getSecondaryTypeFromType(selectedField.type);
  // Salesforce includes decimal places in the precision, the form has the number of digits to the left of the decimal.
  // Both are 0 for types that are not numeric, in which case the defaults are kept.
  const { precision, scale } = selectedField;
  if (precision && precision > (scale || 0)) {
    field.precision.value = String(precision - (scale || 0));
    field.scale.value = String(scale || 0);
  }

  const { rows, allValid } = calculateFieldValidity([field]);
  return { field: rows[0], isValid: allValid };
}

/**
 * The description is not included in the describe result
 */
export async function fetchFieldDescription(org: SalesforceOrgUi, sobject: string, fieldApiName: string): Promise<string> {
  const { queryResults } = await query<CustomFieldRecord>(org, buildCustomFieldQuery(sobject, fieldApiName), true);
  const [record] = queryResults.records;
  if (!record?.Metadata) {
    throw new Error(`No metadata was returned for ${fieldApiName}`);
  }
  return record.Metadata.description || '';
}
