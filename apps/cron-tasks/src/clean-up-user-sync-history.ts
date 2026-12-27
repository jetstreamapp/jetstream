import { prisma } from './config/db.config';
import { logger } from './config/logger.config';
import { cleanUpUserSyncHistory } from './utils/clean-up-user-sync-history.utils';

cleanUpUserSyncHistory(prisma)
  // Exit explicitly, the database pool otherwise keeps the process alive until its connections idle out
  .then(() => process.exit(0))
  .catch((err) => {
    logger.error(err);
    process.exit(1);
  });
