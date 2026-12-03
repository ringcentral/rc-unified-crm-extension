import { QueryTypes, Sequelize } from 'sequelize';
import { migrateOAuthTokenBatch, migrateOAuthTokenSchema } from '../../lib/migrateOAuthTokenStorage';
import { isEncryptedCredential } from '../../lib/tokenEncryption';

describe('migrateOAuthTokenSchema', () => {
    const boundedUserColumns = { accessToken: { type: 'VARCHAR(2500)' }, refreshToken: { type: 'VARCHAR(2500)' } };
    const boundedAdminColumns = { adminAccessToken: { type: 'VARCHAR(512)' }, adminRefreshToken: { type: 'VARCHAR(512)' } };
    const textUserColumns = { accessToken: { type: 'TEXT' }, refreshToken: { type: 'TEXT' } };
    const textAdminColumns = { adminAccessToken: { type: 'TEXT' }, adminRefreshToken: { type: 'TEXT' } };

    function mockPostgres() {
        const transaction = {};
        const query = jest.fn();
        const describeTable = jest.fn();
        const target = {
            getDialect: () => 'postgres',
            getQueryInterface: () => ({ describeTable, quoteIdentifier: (name: string) => `"${name}"` }),
            query,
            transaction: jest.fn((_, callback) => callback(transaction)),
        };
        return { target: target as unknown as Sequelize, transaction, query, describeTable };
    }

    test('changes both PostgreSQL tables under the migration lock', async () => {
        const { target, transaction, query, describeTable } = mockPostgres();
        describeTable.mockResolvedValueOnce(boundedUserColumns).mockResolvedValueOnce(boundedAdminColumns)
            .mockResolvedValueOnce(boundedUserColumns).mockResolvedValueOnce(boundedAdminColumns);

        await migrateOAuthTokenSchema(target);

        expect(describeTable).toHaveBeenNthCalledWith(3, 'users', { transaction, logging: false });
        expect(query.mock.calls.map(([sql]) => sql)).toEqual([
            expect.stringMatching(/^SELECT pg_advisory_xact_lock\(/),
            'ALTER TABLE "users" ALTER COLUMN "accessToken" TYPE TEXT, ALTER COLUMN "refreshToken" TYPE TEXT',
            'ALTER TABLE "adminConfigs" ALTER COLUMN "adminAccessToken" TYPE TEXT, ALTER COLUMN "adminRefreshToken" TYPE TEXT',
        ]);
    });

    test('rechecks the schema after a concurrent process finishes first', async () => {
        const { target, query, describeTable } = mockPostgres();
        describeTable.mockResolvedValueOnce(boundedUserColumns).mockResolvedValueOnce(boundedAdminColumns)
            .mockResolvedValueOnce(textUserColumns).mockResolvedValueOnce(textAdminColumns);

        await migrateOAuthTokenSchema(target);
        expect(query).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['VARCHAR(3500)', 'CHARACTER VARYING(4000)'],
        ['CHARACTER VARYING', 'TEXT'],
    ])('keeps adequately sized user token columns (%s and %s)', async (accessType, refreshType) => {
        const { target, query, describeTable } = mockPostgres();
        describeTable.mockResolvedValueOnce({ accessToken: { type: accessType }, refreshToken: { type: refreshType } })
            .mockResolvedValueOnce(textAdminColumns);

        await migrateOAuthTokenSchema(target);

        expect(query).not.toHaveBeenCalled();
    });
});

describe('migrateOAuthTokenBatch', () => {
    let sequelize: Sequelize;
    let previousKey: string | undefined;

    beforeEach(async () => {
        previousKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
        process.env.OAUTH_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
        sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
        await sequelize.query('CREATE TABLE users (id TEXT PRIMARY KEY, platform TEXT, accessToken VARCHAR(2500), refreshToken VARCHAR(2500), platformAdditionalInfo JSON)');
        await sequelize.query('CREATE TABLE adminConfigs (id TEXT PRIMARY KEY, adminAccessToken VARCHAR(512), adminRefreshToken VARCHAR(512))');
        await sequelize.query('CREATE TABLE caches (id TEXT PRIMARY KEY, cacheKey TEXT, data JSON)');
    });

    afterEach(async () => {
        if (previousKey === undefined) {
            delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
        } else {
            process.env.OAUTH_TOKEN_ENCRYPTION_KEY = previousKey;
        }
        await sequelize.close();
    });

    async function selectOne(sql: string) {
        const [row] = await sequelize.query<Record<string, string>>(sql, { type: QueryTypes.SELECT });
        return row;
    }

    test('encrypts legacy credentials in all three tables and leaves other values intact', async () => {
        await sequelize.query('INSERT INTO users VALUES ($id, $platform, $access, $refresh, $info)', { bind: {
            id: 'bullhorn-1', platform: 'bullhorn', access: 'access-token', refresh: 'refresh-token',
            info: JSON.stringify({ bhRestToken: 'rest-token', name: 'User' }),
        } });
        await sequelize.query("INSERT INTO users VALUES ('vinsolutions-1', 'vinsolutions', 'vinsolutions-connected', '', NULL)");
        await sequelize.query("INSERT INTO adminConfigs VALUES ('admin-1', 'admin-access-token', 'admin-refresh-token')");
        await sequelize.query('INSERT INTO caches VALUES ($id, $key, $data)', { bind: {
            id: 'support-vinsolutions-leadManagement-token', key: 'vinsolutions-leadManagement-token',
            data: JSON.stringify({ accessToken: 'support-access-token' }),
        } });
        await sequelize.query('INSERT INTO caches VALUES ($id, $key, $data)', { bind: {
            id: 'unrelated', key: 'unrelated', data: JSON.stringify({ accessToken: 'unrelated-value' }),
        } });

        await expect(migrateOAuthTokenBatch({ table: 'users' }, sequelize)).resolves.toEqual({ updated: 1, scanned: 2, nextAfterId: null });
        await expect(migrateOAuthTokenBatch({ table: 'adminConfigs' }, sequelize)).resolves.toEqual({ updated: 1, scanned: 1, nextAfterId: null });
        await expect(migrateOAuthTokenBatch({ table: 'cache' }, sequelize)).resolves.toEqual({ updated: 1, scanned: 1, nextAfterId: null });

        const user = await selectOne("SELECT * FROM users WHERE id = 'bullhorn-1'");
        expect(isEncryptedCredential(user.accessToken)).toBe(true);
        expect(isEncryptedCredential(user.refreshToken)).toBe(true);
        expect(isEncryptedCredential(JSON.parse(user.platformAdditionalInfo).bhRestToken)).toBe(true);
        expect(JSON.parse(user.platformAdditionalInfo).name).toBe('User');
        expect(await selectOne("SELECT accessToken, refreshToken FROM users WHERE id = 'vinsolutions-1'")).toEqual({
            accessToken: 'vinsolutions-connected', refreshToken: '',
        });
        const admin = await selectOne('SELECT * FROM adminConfigs');
        expect(isEncryptedCredential(admin.adminAccessToken)).toBe(true);
        expect(isEncryptedCredential(admin.adminRefreshToken)).toBe(true);
        const support = await selectOne("SELECT * FROM caches WHERE id = 'support-vinsolutions-leadManagement-token'");
        expect(isEncryptedCredential(JSON.parse(support.data).accessToken)).toBe(true);
        const unrelated = await selectOne("SELECT * FROM caches WHERE id = 'unrelated'");
        expect(JSON.parse(unrelated.data).accessToken).toBe('unrelated-value');

        for (const table of ['users', 'adminConfigs', 'cache'] as const) {
            await expect(migrateOAuthTokenBatch({ table }, sequelize)).resolves.toMatchObject({ updated: 0 });
        }
        expect(await selectOne("SELECT * FROM users WHERE id = 'bullhorn-1'")).toEqual(user);
    });

    test('resumes after the last row of a bounded batch', async () => {
        const rows = Array.from({ length: 101 }, (_, index) => ({
            id: String(index).padStart(3, '0'), accessToken: 'legacy-access-token',
        }));
        await sequelize.getQueryInterface().bulkInsert('users', rows);

        const first = await migrateOAuthTokenBatch({ table: 'users' }, sequelize);
        expect(first).toEqual({ updated: 100, scanned: 100, nextAfterId: '099' });
        await expect(migrateOAuthTokenBatch({ table: 'users', afterId: first.nextAfterId }, sequelize))
            .resolves.toEqual({ updated: 1, scanned: 1, nextAfterId: null });
    });

    test('migrates only the exact user and leaves near matches unchanged on repeat', async () => {
        await sequelize.getQueryInterface().bulkInsert('users', ['8016', '8017', '8017-clio', '80170'].map(id => ({
            id, platform: 'clio', accessToken: 'legacy-access-token', refreshToken: 'legacy-refresh-token',
        })));

        const input = { table: 'users' as const, userId: '8017' };
        await expect(migrateOAuthTokenBatch(input, sequelize)).resolves.toEqual({ updated: 1, scanned: 1, nextAfterId: null });
        const migrated = await selectOne("SELECT accessToken, refreshToken FROM users WHERE id = '8017'");
        expect(isEncryptedCredential(migrated.accessToken)).toBe(true);
        expect(isEncryptedCredential(migrated.refreshToken)).toBe(true);

        await expect(migrateOAuthTokenBatch(input, sequelize)).resolves.toEqual({ updated: 0, scanned: 1, nextAfterId: null });
        expect(await selectOne("SELECT accessToken, refreshToken FROM users WHERE id = '8017'")).toEqual(migrated);
        await expect(migrateOAuthTokenBatch({ table: 'users', userId: '801' }, sequelize))
            .resolves.toEqual({ updated: 0, scanned: 0, nextAfterId: null });
        expect(await sequelize.query("SELECT accessToken, refreshToken FROM users WHERE id <> '8017'", { type: QueryTypes.SELECT }))
            .toEqual(Array.from({ length: 3 }, () => ({ accessToken: 'legacy-access-token', refreshToken: 'legacy-refresh-token' })));
    });

    test('rejects empty IDs and single-user options on the wrong table or with a cursor', async () => {
        await expect(migrateOAuthTokenBatch({ table: 'users', userId: '  ' }, sequelize)).rejects.toThrow('userId must be a nonempty string');
        await expect(migrateOAuthTokenBatch({ table: 'adminConfigs', userId: '8017' }, sequelize)).rejects.toThrow('userId requires the users table');
        await expect(migrateOAuthTokenBatch({ table: 'users', userId: '8017', afterId: '8016' }, sequelize)).rejects.toThrow('and no cursor');
    });

    test('rolls back the entire batch if any stored ciphertext fails to authenticate', async () => {
        await sequelize.query("INSERT INTO users (id, accessToken) VALUES ('a', 'legacy-access-token'), ('b', 'ac-token:invalid')");

        await expect(migrateOAuthTokenBatch({ table: 'users' }, sequelize)).rejects.toThrow('The batch was not confirmed');
        expect((await selectOne("SELECT accessToken FROM users WHERE id = 'a'")).accessToken).toBe('legacy-access-token');
    });
});
