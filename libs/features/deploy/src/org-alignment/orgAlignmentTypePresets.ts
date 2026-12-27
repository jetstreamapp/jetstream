import { COMMON_METADATA_TYPES } from '@jetstream/connected-ui';

/** Types that are easily forgotten in a deployment and noticed by users right away are part of the default comparison */
export const ORG_ALIGNMENT_COMMON_METADATA_TYPES = Array.from(
  new Set([...COMMON_METADATA_TYPES, 'CustomApplication', 'CustomPermission', 'Layout', 'QuickAction']),
).sort();

export interface OrgAlignmentTypePreset {
  id: string;
  label: string;
  metadataTypes: string[];
}

/** Starting points for a comparison with one task in mind */
export const ORG_ALIGNMENT_TYPE_PRESETS: OrgAlignmentTypePreset[] = [
  { id: 'common', label: 'Common', metadataTypes: ORG_ALIGNMENT_COMMON_METADATA_TYPES },
  {
    id: 'common-fast',
    label: 'Common without Profiles and Email Templates (faster)',
    metadataTypes: ORG_ALIGNMENT_COMMON_METADATA_TYPES.filter((type) => type !== 'Profile' && type !== 'EmailTemplate'),
  },
  {
    id: 'code',
    label: 'Code',
    metadataTypes: [
      'ApexClass',
      'ApexComponent',
      'ApexPage',
      'ApexTrigger',
      'AuraDefinitionBundle',
      'CustomLabel',
      'LightningComponentBundle',
      'LightningMessageChannel',
      'StaticResource',
    ],
  },
  {
    id: 'automation',
    label: 'Automation',
    metadataTypes: [
      'ApexTrigger',
      'ApprovalProcess',
      'AssignmentRule',
      'AutoResponseRules',
      'DuplicateRule',
      'EscalationRule',
      'Flow',
      'FlowDefinition',
      'MatchingRule',
      'ValidationRule',
      'WorkflowAlert',
      'WorkflowFieldUpdate',
      'WorkflowOutboundMessage',
      'WorkflowRule',
      'WorkflowTask',
    ],
  },
  {
    id: 'data-model',
    label: 'Data Model and Page Layouts',
    metadataTypes: [
      'BusinessProcess',
      'CompactLayout',
      'CustomField',
      'CustomMetadata',
      'CustomObject',
      'FieldSet',
      'FlexiPage',
      'GlobalValueSet',
      'Layout',
      'ListView',
      'QuickAction',
      'RecordType',
      'StandardValueSet',
      'ValidationRule',
      'WebLink',
    ],
  },
  {
    id: 'security',
    label: 'Security and Access',
    metadataTypes: [
      'CustomPermission',
      'Group',
      'MutingPermissionSet',
      'PermissionSet',
      'PermissionSetGroup',
      'Profile',
      'Queue',
      'Role',
      'SharingCriteriaRule',
      'SharingOwnerRule',
    ],
  },
];
