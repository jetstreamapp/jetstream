import { defineConfig } from '@prisma/orm-postgres/config';
import 'dotenv/config';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  orm: defineConfig({
    contract: 'prisma/contract.prisma',
    // Emitted contract.json and contract.d.ts are committed, they are what the app and CLI read
    output: 'libs/prisma/src/lib/contract',
    migrations: { dir: 'prisma/migrations' },
    db: {
      // Not needed to emit the contract, so builds without a database can leave it unset
      connection: process.env['JETSTREAM_POSTGRES_DBURI'] ?? '',
    },
  }),
  skills: {
    agents: ['claude'],
  },
});
