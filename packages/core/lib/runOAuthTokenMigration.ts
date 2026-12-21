export type OAuthTokenMigrationEvent = { table?: string; afterId?: string; userId?: string };

// Shared by the migrateOAuthTokenStorage Lambda and the dbAccessor Lambda.
export async function runOAuthTokenMigration(event?: OAuthTokenMigrationEvent) {
  const { table, afterId, userId } = event ?? {};
  const singleUser = userId !== undefined;
  if (singleUser) {
    if (typeof userId !== 'string' || !userId.trim() || table !== undefined || afterId !== undefined) {
      throw new Error('To migrate one user, pass the exact userId by itself');
    }
  } else {
    if (table !== 'users' && table !== 'adminConfigs' && table !== 'cache') {
      throw new Error('Choose an OAuth token migration table: users, adminConfigs, or cache');
    }
    if (afterId !== undefined && typeof afterId !== 'string') {
      throw new Error('OAuth token migration afterId must be a string');
    }
  }

  const { requireTokenEncryptionKey } = require('./tokenEncryption');
  const { migrateOAuthTokenSchema, migrateOAuthTokenBatch } = require('./migrateOAuthTokenStorage');
  requireTokenEncryptionKey();
  try {
    if (singleUser) {
      return await migrateOAuthTokenBatch({ table: 'users', userId });
    }
    await migrateOAuthTokenSchema();
    return await migrateOAuthTokenBatch({ table, afterId });
  } catch {
    // SQL errors can contain bound parameters or row data.
    throw new Error('OAuth token storage migration failed');
  }
}
