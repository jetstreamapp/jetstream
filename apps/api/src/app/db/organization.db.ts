import { prisma } from '@jetstream/api-config';
import { requireRow, type DbExecutor } from '@jetstream/prisma';
import { Maybe } from '@jetstream/types';

const selectOrgGroup = (db: DbExecutor = prisma) =>
  db.orm.public.JetstreamOrganization.select('id', 'name', 'description', 'createdAt', 'updatedAt').include('orgs', (orgs) =>
    orgs.select('uniqueId'),
  );

export const findByUserId = async ({ userId }: { userId: string }) => {
  return await selectOrgGroup().where({ userId }).all();
};

export const findById = async ({ id, userId }: { id: string; userId: string }) => {
  return await selectOrgGroup().where({ id, userId }).firstOrThrow();
};

export const create = async (
  userId: string,
  payload: {
    name: string;
    description?: Maybe<string>;
  },
) => {
  return await selectOrgGroup().create({
    userId,
    name: payload.name.trim(),
    description: payload.description?.trim(),
  });
};

export const update = async (
  userId,
  id,
  payload: {
    name: string;
    description?: Maybe<string>;
  },
) => {
  return requireRow(
    await selectOrgGroup()
      .where({ userId, id })
      .updateFirst({
        name: payload.name.trim(),
        description: payload.description?.trim() ?? null,
      }),
  );
};

export const deleteOrgGroup = async (userId, id) => {
  return requireRow(await selectOrgGroup().where({ userId, id }).deleteFirst());
};

/**
 * Delete an org group along with every org in it, atomically.
 * Returns the deleted orgs so the caller can record an audit log entry for each one.
 */
export const deleteOrgGroupAndAllOrgs = async (userId: string, id: string) => {
  return await prisma.transaction(async (tx) => {
    const orgsInGroup = tx.orm.public.SalesforceOrg.where({ jetstreamOrganizationId: id, jetstreamUserId2: userId });

    const deletedOrgs = await orgsInGroup
      .select('uniqueId', 'username', 'label', 'orgName', 'loginUrl', 'instanceUrl', 'orgIsSandbox')
      .all();

    await orgsInGroup.deleteAndCount();

    const orgGroup = requireRow(await selectOrgGroup(tx).where({ userId, id }).deleteFirst());

    return { orgGroup, deletedOrgs };
  });
};
