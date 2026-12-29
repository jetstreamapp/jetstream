import type { OrgClient, OrgInfo } from './types';

/**
 * The one switch for production targets. While it is false, records are only written to sandbox and scratch orgs, on
 * every path: a new migration, a package, a migration that is opened again, retry and undo. A production source is
 * always allowed.
 */
export const ALLOW_PRODUCTION_TARGETS: boolean = false;

/** Why nothing can be written to an org, or null when it can be a target. Not knowing what kind of org it is blocks it. */
export function getTargetBlockReason(
  { label, isSandbox }: Pick<OrgInfo, 'label' | 'isSandbox'>,
  allowProduction = ALLOW_PRODUCTION_TARGETS,
): string | null {
  if (allowProduction || isSandbox === true) {
    return null;
  }
  if (isSandbox === false) {
    return `${label} is not a sandbox. For now, records can only be migrated to sandbox and scratch orgs.`;
  }
  return `Could not confirm that ${label} is a sandbox. Check that the connected user can read the Organization object, then try again.`;
}

/** What is known about the org comes with the reason, for a stored migration that is opened to look at */
export class TargetBlockedError extends Error {
  constructor(
    message: string,
    readonly info: OrgInfo,
  ) {
    super(message);
  }
}

/** Asks the org itself and throws the reason when nothing can be written to it */
export async function assertTargetAllowed(target: OrgClient, allowProduction = ALLOW_PRODUCTION_TARGETS): Promise<OrgInfo> {
  const info = await target.info();
  const blockReason = getTargetBlockReason(info, allowProduction);
  if (blockReason) {
    throw new TargetBlockedError(blockReason, info);
  }
  return info;
}

/**
 * The target of a migration that was stored before. What it did can still be looked at when nothing can be written any
 * more: the org may be gone, or it cannot be reached.
 */
export async function readStoredTarget(target: OrgClient, orgId: string): Promise<{ info: OrgInfo; readOnlyReason: string | null }> {
  try {
    return { info: await assertTargetAllowed(target), readOnlyReason: null };
  } catch (ex) {
    const unknownOrg: OrgInfo = { orgId, userId: '', isSandbox: null, sandboxName: null, instanceUrl: '', label: '' };
    return {
      info: ex instanceof TargetBlockedError ? ex.info : unknownOrg,
      readOnlyReason: ex instanceof Error ? ex.message : String(ex),
    };
  }
}
