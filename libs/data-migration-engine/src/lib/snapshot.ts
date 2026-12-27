import type { DescribeSObjectResult, Field } from '@jetstream/types';
import type { EngineContext } from './context';
import type { DescribeMap } from './plan';
import type { OrgInfo, StagingStore } from './types';

const SNAPSHOT_NAME = '_source';

type SlimField = Pick<
  Field,
  | 'name'
  | 'label'
  | 'type'
  | 'referenceTo'
  | 'createable'
  | 'updateable'
  | 'nillable'
  | 'nameField'
  | 'filterable'
  | 'externalId'
  | 'length'
  | 'calculated'
  | 'unique'
  | 'idLookup'
>;

/** What the source org looked like when it was read, enough to load the staged records without it */
export interface SourceSnapshot {
  sourceDescribes: DescribeMap;
  keyPrefixes: Record<string, string>;
  sourceInfo: OrgInfo | null;
}

/** The part of a describe that planning needs */
export function slimDescribe(describe: DescribeSObjectResult) {
  return {
    name: describe.name,
    label: describe.label,
    keyPrefix: describe.keyPrefix,
    queryable: describe.queryable,
    createable: describe.createable,
    updateable: describe.updateable,
    childRelationships: [],
    recordTypeInfos: describe.recordTypeInfos ?? [],
    fields: describe.fields.map(
      ({
        name,
        label,
        type,
        referenceTo,
        createable,
        updateable,
        nillable,
        nameField,
        filterable,
        externalId,
        length,
        calculated,
        unique,
        idLookup,
      }): SlimField => ({
        name,
        label,
        type,
        referenceTo,
        createable,
        updateable,
        nillable,
        nameField,
        filterable,
        externalId,
        length,
        calculated,
        unique,
        idLookup,
      }),
    ),
  };
}

export async function saveSourceSnapshot({ staging, plan, sourceDescribes, sourceInfo }: EngineContext): Promise<void> {
  await staging.writeChunk('ids', SNAPSHOT_NAME, 0, [
    {
      sourceDescribes: Object.fromEntries(plan.order.map((sobject) => [sobject, slimDescribe(sourceDescribes[sobject])])),
      keyPrefixes: plan.keyPrefixes,
      sourceInfo,
    },
  ]);
}

/** Null when the source was not read completely, or was read by an earlier version */
export async function readSourceSnapshot(staging: StagingStore): Promise<SourceSnapshot | null> {
  if (!(await staging.listChunks('ids', SNAPSHOT_NAME)).length) {
    return null;
  }
  const [snapshot] = await staging.readChunk('ids', SNAPSHOT_NAME, 0);
  return snapshot as SourceSnapshot;
}
