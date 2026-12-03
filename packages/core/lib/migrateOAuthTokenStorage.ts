import { QueryTypes, Sequelize, Transaction } from 'sequelize';
import { encryptLegacyTokenRow, USER_TOKEN_STORAGE_LENGTH, VINSOLUTIONS_SUPPORT_TOKEN_CACHE_PREFIX } from '../models/tokenStorageFields';
import { assertTokenEncryptionKeyConfigured } from './tokenEncryption';

const TOKEN_COLUMNS = {
    users: ['accessToken', 'refreshToken'],
    adminConfigs: ['adminAccessToken', 'adminRefreshToken'],
};
const TOKEN_SCHEMA_LOCK = 4972002;
const BATCH_SIZE = 100;

const BACKFILL_TABLES = {
    users: {
        name: 'users',
        columns: ['id', 'platform', ...TOKEN_COLUMNS.users, 'platformAdditionalInfo'],
        jsonColumn: 'platformAdditionalInfo',
    },
    adminConfigs: {
        name: 'adminConfigs',
        columns: ['id', ...TOKEN_COLUMNS.adminConfigs],
        jsonColumn: undefined,
    },
    cache: {
        name: 'caches',
        columns: ['id', 'cacheKey', 'data'],
        jsonColumn: 'data',
    },
};

type BackfillTable = keyof typeof BACKFILL_TABLES;
type TokenRow = Record<string, any> & { id: string };

async function getColumnsToWiden(sequelize: Sequelize, transaction?: Transaction) {
    const queryInterface = sequelize.getQueryInterface();
    const columnsToWiden: { table: string; columns: string[] }[] = [];
    const queryOptions = { transaction, logging: false as const };
    for (const [table, columns] of Object.entries(TOKEN_COLUMNS)) {
        const description = await queryInterface.describeTable(table, queryOptions);
        const boundedColumns = columns.filter(column => {
            if (!description[column]) {
                throw new Error(`OAuth token column ${table}.${column} is missing`);
            }
            const type = description[column].type.toUpperCase();
            if (type === 'TEXT') {
                return false;
            }
            if (table === 'users') {
                if (type === 'VARCHAR' || type === 'CHARACTER VARYING') {
                    return false;
                }
                const varcharLength = /^(?:VARCHAR|CHARACTER VARYING)\((\d+)\)$/.exec(type);
                return !varcharLength || Number(varcharLength[1]) < USER_TOKEN_STORAGE_LENGTH;
            }
            return true;
        });
        if (boundedColumns.length > 0) {
            columnsToWiden.push({ table, columns: boundedColumns });
        }
    }
    return columnsToWiden;
}

async function migrateOAuthTokenSchema(sequelize: Sequelize = require('../models/sequelize').sequelize) {
    // SQLite does not enforce VARCHAR lengths. Preserve PostgreSQL columns that already fit the model.
    if (sequelize.getDialect() !== 'postgres' || (await getColumnsToWiden(sequelize)).length === 0) {
        return;
    }

    const queryInterface = sequelize.getQueryInterface();
    await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, async transaction => {
        // Multiple instances can reach startup together. Recheck after the migration lock.
        await sequelize.query(`SELECT pg_advisory_xact_lock(${TOKEN_SCHEMA_LOCK})`, { transaction, logging: false });
        for (const { table, columns } of await getColumnsToWiden(sequelize, transaction)) {
            const alterations = columns.map(column => `ALTER COLUMN ${queryInterface.quoteIdentifier(column, true)} TYPE TEXT`);
            await sequelize.query(`ALTER TABLE ${queryInterface.quoteIdentifier(table, true)} ${alterations.join(', ')}`, {
                transaction,
                logging: false,
            });
        }
    });
}

async function migrateOAuthTokenBatch(
    { table, afterId, userId }: { table: BackfillTable; afterId?: string; userId?: string },
    sequelize: Sequelize = require('../models/sequelize').sequelize,
) {
    if (!Object.prototype.hasOwnProperty.call(BACKFILL_TABLES, table)) {
        throw new Error('OAuth token backfill table must be users, adminConfigs, or cache');
    }
    if (afterId !== undefined && typeof afterId !== 'string') {
        throw new Error('OAuth token backfill cursor must be a string');
    }
    if (userId !== undefined) {
        if (typeof userId !== 'string' || userId.trim().length === 0) {
            throw new Error('OAuth token backfill userId must be a nonempty string');
        }
        if (table !== 'users' || afterId !== undefined) {
            throw new Error('OAuth token backfill userId requires the users table and no cursor');
        }
    }
    assertTokenEncryptionKeyConfigured();

    const sqlite = sequelize.getDialect() === 'sqlite';
    const { name, columns, jsonColumn } = BACKFILL_TABLES[table];
    const queryInterface = sequelize.getQueryInterface();
    const tableName = queryInterface.quoteIdentifier(name, true);
    const selectColumns = columns.map(column => queryInterface.quoteIdentifier(column, true)).join(', ');
    const idColumn = queryInterface.quoteIdentifier('id');
    const filters: string[] = [];
    const selectBind: Record<string, string> = {};
    if (userId !== undefined) {
        filters.push(`${idColumn} = $userId`);
        selectBind.userId = userId;
    } else if (afterId !== undefined) {
        filters.push(`${idColumn} > $afterId`);
        selectBind.afterId = afterId;
    }
    if (table === 'cache') {
        filters.push(`${idColumn} LIKE $cacheIdPattern`);
        selectBind.cacheIdPattern = `${VINSOLUTIONS_SUPPORT_TOKEN_CACHE_PREFIX}%-token`;
    }
    const whereClause = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const limit = userId === undefined ? BATCH_SIZE : 1;
    const transactionOptions = sqlite
        ? { type: Transaction.TYPES.IMMEDIATE }
        : { isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED };

    try {
        return await sequelize.transaction(transactionOptions, async transaction => {
            // Use stored values, without the model's decrypting getters. Row locks keep refreshes
            // from racing with the read and update. SQLite's IMMEDIATE transaction locks writers.
            const rows = await sequelize.query<TokenRow>(
                `SELECT ${selectColumns} FROM ${tableName}${whereClause} ORDER BY ${idColumn} LIMIT ${limit}${sqlite ? '' : ' FOR UPDATE'}`,
                { type: QueryTypes.SELECT, transaction, bind: selectBind, logging: false },
            );
            let updated = 0;
            for (const row of rows) {
                if (sqlite && jsonColumn && typeof row[jsonColumn] === 'string') {
                    row[jsonColumn] = JSON.parse(row[jsonColumn]);
                }
                const changes = Object.entries(encryptLegacyTokenRow(table, row));
                if (changes.length === 0) {
                    continue;
                }
                const updateBind: Record<string, unknown> = { id: row.id };
                const assignments = changes.map(([column, value]) => {
                    updateBind[column] = column === jsonColumn ? JSON.stringify(value) : value;
                    return `${queryInterface.quoteIdentifier(column, true)} = $${column}`;
                });
                await sequelize.query(`UPDATE ${tableName} SET ${assignments.join(', ')} WHERE ${idColumn} = $id`, {
                    transaction,
                    bind: updateBind,
                    logging: false,
                });
                updated++;
            }
            return {
                updated,
                scanned: rows.length,
                nextAfterId: userId === undefined && rows.length === BATCH_SIZE ? rows[rows.length - 1].id : null,
            };
        });
    }
    catch {
        // Database errors can contain SQL parameters and row data.
        throw new Error(`OAuth token backfill failed for ${table}. The batch was not confirmed.`);
    }
}

export { migrateOAuthTokenBatch, migrateOAuthTokenSchema };
