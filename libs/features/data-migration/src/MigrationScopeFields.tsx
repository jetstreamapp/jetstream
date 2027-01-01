import type { DescribeMap, MigrationRecipe, ObjectSettings } from '@jetstream/data-migration-engine';
import { compilePlan, getScopeObjects } from '@jetstream/data-migration-engine';
import { Modal } from '@jetstream/ui';
import { useMemo, useState } from 'react';
import { describeFieldSummary } from './migration-field-choice';
import { MigrationFieldList } from './MigrationFieldList';

interface MigrationScopeFieldsProps {
  recipe: MigrationRecipe;
  sourceDescribes: DescribeMap;
  targetDescribes: DescribeMap;
  getObjectLabel: (sobject: string) => string;
  onChange: (sobject: string, settings: Partial<ObjectSettings>) => void;
}

/** Which fields of each selected object are read, and how their values are masked, before anything is read */
export const MigrationScopeFields = ({ recipe, sourceDescribes, targetDescribes, getObjectLabel, onChange }: MigrationScopeFieldsProps) => {
  const [openObject, setOpenObject] = useState<string | null>(null);
  const sobjects = getScopeObjects(recipe);
  const plan = useMemo(() => compilePlan(recipe, sourceDescribes, targetDescribes, []), [recipe, sourceDescribes, targetDescribes]);
  const openPlan = openObject ? plan.objects[openObject] : undefined;

  return (
    <div className="slds-m-top_small" role="group" aria-label="Fields" data-testid="migration-scope-fields">
      <p>Fields to read:</p>
      {sobjects.map((sobject) => {
        const objectPlan = plan.objects[sobject];
        const label = getObjectLabel(sobject);
        return (
          <button
            key={sobject}
            className="slds-button slds-button_neutral slds-m-left_none slds-m-right_x-small slds-m-top_xx-small"
            aria-haspopup="dialog"
            disabled={!objectPlan}
            title={objectPlan ? 'Choose fields and masking' : 'The fields are not available in both orgs yet'}
            onClick={() => setOpenObject(sobject)}
          >
            {label}: {objectPlan ? describeFieldSummary(objectPlan) : 'fields not loaded'}
          </button>
        );
      })}
      {openObject && openPlan && (
        <Modal
          header={`${getObjectLabel(openObject)} fields`}
          tagline={describeFieldSummary(openPlan)}
          size="lg"
          onClose={() => setOpenObject(null)}
          footer={
            <button className="slds-button slds-button_brand" onClick={() => setOpenObject(null)}>
              Done
            </button>
          }
        >
          <p className="slds-m-bottom_x-small">
            Excluded fields are not read from the source org. Masked values are replaced before they are stored on this device.
          </p>
          <MigrationFieldList
            objectPlan={openPlan}
            sourceDescribe={sourceDescribes[openObject]}
            targetDescribe={targetDescribes[openObject]}
            maskContactDetails={!!recipe.options.maskContactDetails}
            tableMaxHeight="50vh"
            disabled={false}
            onChange={(settings) => onChange(openObject, settings)}
          />
        </Modal>
      )}
    </div>
  );
};
