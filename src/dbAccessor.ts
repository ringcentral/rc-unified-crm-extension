// @ts-check


const { sequelize } = /** @type {any} */ (require('@app-connect/core/models/sequelize'));
const logger = /** @type {any} */ (require('@app-connect/core/lib/logger'));
// require('dotenv').config();
/**
 * Pass {"dbQuery": "<sql>"} to run SQL, or {"migrateOAuthTokens": {"table": "users"}}
 * to run one OAuth token encryption batch. Migration errors are thrown so the
 * invocation fails instead of looking successful.
 * @param {{ dbQuery?: string, migrateOAuthTokens?: { table?: string, afterId?: string, userId?: string } }} input
 * @returns {Promise<unknown>}
 */
async function executeQuery(input) {
    if (input && input.migrateOAuthTokens !== undefined) {
        const { runOAuthTokenMigration } = /** @type {any} */ (require('@app-connect/core/lib/runOAuthTokenMigration'));
        const result = await runOAuthTokenMigration(input.migrateOAuthTokens);
        logger.info(JSON.stringify(result));
        return result;
    }
    try {
        logger.info(input.dbQuery);
        const result = await sequelize.query(input.dbQuery);
        logger.info(JSON.stringify(result, null, 2));
        return result;
    }
    catch (e) {
        logger.error(e.message);
    }
}



exports.app = executeQuery;

export { };
