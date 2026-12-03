
// @ts-check

/**
 * lambda file
 */
const serverlessHTTP = /** @type {any} */ (require('serverless-http'));
const { getServer } = /** @type {any} */ (require('./index'));
const logger = /** @type {any} */ (require('@app-connect/core/lib/logger'));

const httpHandler = serverlessHTTP(getServer());

// HTTP-only handler
exports.app = httpHandler;

// Dedicated scheduled handler
exports.bullhornScheduledReport = async () => {
    const bullhornReport = /** @type {any} */ (require('./connectors/bullhorn/report'));
    if (process.env.ENABLE_BULLHORN_REPORT === 'true') {
        logger.info('Start Sending Bullhorn report');
        //await bullhorn.sendMonthlyCsvReportByEmail();
        await bullhornReport.sendMonthlyCsvReportByEmailWithSalesforceData();
        logger.info('Bullhorn report sent successfully');
    } else {
        logger.info('Bullhorn report is not enabled');
    }
    return { statusCode: 200, body: 'ok' };
};

exports.clearExpiredCache = async () => {
    const { clearExpiredCache } = /** @type {any} */ (require('@app-connect/core/lib/cacheCleanup'));
    const deletedCount = await clearExpiredCache();
    return {
        statusCode: 200,
        body: JSON.stringify({ deletedCount }),
    };
};

exports.migrateOAuthTokenStorage = async (event?: { table?: string; afterId?: string; userId?: string }) => {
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

    const { assertTokenEncryptionKeyConfigured } = require('@app-connect/core/lib/tokenEncryption');
    const { migrateOAuthTokenSchema, migrateOAuthTokenBatch } = require('@app-connect/core/lib/migrateOAuthTokenStorage');
    assertTokenEncryptionKeyConfigured();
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
};

export {};
