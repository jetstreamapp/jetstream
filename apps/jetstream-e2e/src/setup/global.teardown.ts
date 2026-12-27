import { prisma } from '@jetstream/api-config';
import { test as teardown } from '@playwright/test';
import { and } from '@prisma/orm-postgres/orm-client';

teardown('Delete database records', async ({ page, request }) => {
  console.log('GLOBAL TEARDOWN - STARTED');
  let deletedCount = await prisma.orm.public.User.where((user) =>
    and(user.email.like('test-%'), user.email.like('%getjetstream.app')),
  ).deleteAndCount();
  console.log(`Deleted ${deletedCount} users + dependent records`);

  deletedCount = await prisma.orm.public.PasswordResetToken.where((record) =>
    and(record.email.like('test-%'), record.email.like('%getjetstream.app')),
  ).deleteAndCount();
  console.log(`Deleted ${deletedCount} passwordResetToken records`);

  deletedCount = await prisma.orm.public.LoginActivity.where((record) =>
    and(record.email.like('test-%'), record.email.like('%getjetstream.app')),
  ).deleteAndCount();
  console.log(`Deleted ${deletedCount} loginActivity records`);

  deletedCount = await prisma.orm.public.EmailActivity.where((record) =>
    and(record.email.like('test-%'), record.email.like('%getjetstream.app')),
  ).deleteAndCount();
  console.log(`Deleted ${deletedCount} emailActivity records`);

  // The ORM cannot filter on a path inside a JSON column
  ({ affectedRows: deletedCount } = await prisma.execute(
    prisma.raw.sql`
      DELETE FROM "sessions"
      WHERE "sess"->'user'->>'email' LIKE 'test-%' AND "sess"->'user'->>'email' LIKE '%getjetstream.app'
    `
      .affectedCount()
      .build(),
  ));
  console.log(`Deleted ${deletedCount} session records`);

  // The ORM has no "list contains any of" operator
  ({ affectedRows: deletedCount } = await prisma.execute(
    prisma.raw.sql`
      DELETE FROM "team"
      WHERE "id" IN (
        SELECT "teamId" FROM "login_configuration"
        WHERE "domains" && ARRAY['example.com', 'test.getjetstream.app']::varchar[]
      )
    `
      .affectedCount()
      .build(),
  ));
  console.log(`Deleted ${deletedCount} teams + login configurations`);

  // The connection pool keeps the process alive until it is closed
  await prisma.close();
});
