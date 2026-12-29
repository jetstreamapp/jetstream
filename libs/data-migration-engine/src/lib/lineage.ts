import { queryIn } from './resolve';
import { quoteSoqlValue, to15 } from './soql';
import type { OrgClient, OrgInfo } from './types';

/** Every sandbox gets these from its production org, whatever else it is created with */
const COPIED_OBJECTS = ['User', 'Profile'];
/** The oldest records are the ones that were there before the sandbox was made */
const SAMPLE_SIZE = 20;
const MIN_SHARED = 3;
const MIN_SHARED_PART = 0.5;
/** Some system records have the same Id in every org, with nothing but zeros after the prefix */
const UNIVERSAL_ID = /^\w{3}0+$/;

/**
 * `sandboxOfSource`: the target was copied from the source, which is not a sandbox itself. `sharedOrigin`: both have
 * records of the same production org, such as two of its sandboxes. `notProven`: everything else, also when it could
 * not be checked.
 */
export type OrgRelation = 'sandboxOfSource' | 'sharedOrigin' | 'notProven';

export interface OrgLineage {
  relation: OrgRelation;
  /** From the org itself. Null when it did not say. */
  sourceIsSandbox: boolean | null;
  targetIsSandbox: boolean | null;
}

async function sharesRecords(source: OrgClient, target: OrgClient, sobject: string): Promise<boolean> {
  const ids: string[] = [];
  await source.queryPages(`SELECT Id FROM ${sobject} ORDER BY CreatedDate, Id LIMIT ${SAMPLE_SIZE}`, async (records) => {
    ids.push(...records.map(({ Id }) => String(Id)).filter((id) => !UNIVERSAL_ID.test(to15(id))));
  });
  if (ids.length < MIN_SHARED) {
    return false;
  }
  const found = new Set((await queryIn(target, sobject, [], 'Id', ids.map(quoteSoqlValue))).map(({ Id }) => to15(Id)));
  const shared = ids.filter((id) => found.has(to15(id))).length;
  return shared >= MIN_SHARED && shared / ids.length >= MIN_SHARED_PART;
}

const readInfo = async (client: OrgClient): Promise<OrgInfo | null> => client.info();

/**
 * Whether records can have the same Id in both orgs. Salesforce does not say which org a sandbox was made from, but
 * unrelated orgs never share record Ids, so finding the oldest users or profiles of the source in the target proves it.
 * Never throws: what cannot be checked is not proven.
 */
export async function checkLineage(source: OrgClient, target: OrgClient): Promise<OrgLineage> {
  const [sourceInfo, targetInfo, ...shared] = await Promise.all([
    readInfo(source).catch(() => null),
    readInfo(target).catch(() => null),
    ...COPIED_OBJECTS.map((sobject) => sharesRecords(source, target, sobject).catch(() => false)),
  ]);
  const sourceIsSandbox = sourceInfo?.isSandbox ?? null;
  const targetIsSandbox = targetInfo?.isSandbox ?? null;
  const isSameOrg = !!sourceInfo && !!targetInfo && to15(sourceInfo.orgId) === to15(targetInfo.orgId);
  const hasSharedRecords = !isSameOrg && shared.some(Boolean);
  const isSandboxOfSource = sourceIsSandbox === false && targetIsSandbox === true;
  return {
    relation: !hasSharedRecords ? 'notProven' : isSandboxOfSource ? 'sandboxOfSource' : 'sharedOrigin',
    sourceIsSandbox,
    targetIsSandbox,
  };
}
