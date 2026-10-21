const nock = require('nock');
const { UserModel } = require('@app-connect/core/models/userModel');
const { CacheModel } = require('@app-connect/core/models/cacheModel');
const { MessageLogModel } = require('@app-connect/core/models/messageLogModel');
const { startServer, stopServer, cleanE2EData } = require('./support/serverHarness');

describe('DriveCentric app-level lifecycle', () => {
    const base = 'https://preprod-partnerapigateway.drivecentric.io';
    const storeId = '55555555-5555-4555-8555-555555555555';
    const crmUserId = '66666666-6666-4666-8666-666666666666';
    const customerId = '77777777-7777-4777-8777-777777777777';
    const userId = `${storeId}-${crmUserId}-drivecentric`;
    const prefix = `/api/stores/${storeId}`;
    const previousEnv = { ...process.env };
    let server;
    let client;

    beforeAll(async () => {
        process.env.DRIVECENTRIC_CLIENT_ID = 'e2e-drivecentric-client';
        process.env.DRIVECENTRIC_CLIENT_SECRET = 'e2e-drivecentric-secret';
        process.env.DRIVECENTRIC_API_BASE_URL = base;
        ({ server, client } = await startServer());
    });

    afterAll(async () => {
        await CacheModel.destroy({ where: { userId } });
        await MessageLogModel.destroy({ where: { userId } });
        await cleanE2EData({ userIds: [userId], rcAccountIds: ['drivecentric-e2e-account'] });
        await stopServer(server);
        for (const key of ['DRIVECENTRIC_CLIENT_ID', 'DRIVECENTRIC_CLIENT_SECRET', 'DRIVECENTRIC_API_BASE_URL']) {
            if (previousEnv[key] === undefined) delete process.env[key];
            else process.env[key] = previousEnv[key];
        }
    });

    afterEach(() => { expect(nock.pendingMocks()).toEqual([]); nock.cleanAll(); });

    test('serves the connector manifest including managed authentication fields', async () => {
        const response = await client.get('/crmManifest', { params: { platformName: 'drivecentric' } });
        expect(response.status).toBe(200);
        expect(response.data.platforms.drivecentric.auth.apiKey.page.content).toEqual(expect.arrayContaining([
            expect.objectContaining({ const: 'storeId', managedScope: 'account' }),
            expect.objectContaining({ const: 'crmUserId', managedFieldType: 'dynamic' })
        ]));
        const defaultResponse = await client.get('/crmManifest');
        expect(defaultResponse.data.platforms.drivecentric.displayName).toBe('DriveCentric');
    });

    test('logs in, searches a customer, creates and edits a call, then logs separate SMS records', async () => {
        await CacheModel.destroy({ where: { userId } });
        await MessageLogModel.destroy({ where: { userId } });
        await cleanE2EData({ userIds: [userId], rcAccountIds: ['drivecentric-e2e-account'] });
        nock(base).post('/api/authentication/token', { clientId: 'e2e-drivecentric-client', clientSecret: 'e2e-drivecentric-secret' })
            .query({ 'api-version': '2' }).reply(200, { idToken: 'e2e-partner-token', expiresInSeconds: 3600 });
        const api = () => nock(base).matchHeader('authorization', 'Bearer e2e-partner-token');
        api().get(`${prefix}/user/search`).query(true).reply(200, { data: [{
            identifiers: [{ type: 'CrmId', entity: 'DriveCentric', value: crmUserId }], firstName: 'Alex', lastName: 'Sales'
        }] });
        const login = await client.post('/apiKeyLogin', { platform: 'drivecentric', hostname: 'app.drivecentric.com',
            additionalInfo: { storeId, crmUserId } });
        expect(login.status).toBe(200);
        expect(login.data.jwtToken).toBeTruthy();
        await UserModel.update({ rcAccountId: 'drivecentric-e2e-account' }, { where: { id: userId } });
        const options = { params: { jwtToken: login.data.jwtToken }, headers: { 'rc-account-id': 'e2e-drivecentric-hashed-account' } };

        api().get(`${prefix}/customers`).query(true).reply(200, { customers: [{ id: customerId, firstName: 'Pat', lastName: 'Customer' }] });
        const search = await client.get('/contact', { ...options, params: { ...options.params, phoneNumber: '+14155551234' } });
        expect(search.status).toBe(200);
        expect(search.data.contact).toEqual(expect.arrayContaining([expect.objectContaining({ id: customerId })]));

        let createdBody;
        api().post(`${prefix}/telephony/save-call-update`, body => { createdBody = body; return true; }).query(true).reply(200, {});
        api().post(`${prefix}/customers/${customerId}/note`, body => body.description.includes('Discussed a test drive')).query(true).reply(200, {});
        const call = { id: 'drivecentric-call', telephonySessionId: 'drivecentric-telephony-session', sessionId: 'drivecentric-session',
            direction: 'Outbound', from: { phoneNumber: '+14155550001' }, to: { phoneNumber: '+14155551234' },
            startTime: '2026-10-21T10:00:00.000Z', duration: 120, result: 'Connected' };
        const created = await client.post('/callLog', { logInfo: call, contactId: customerId, contactName: 'Pat Customer',
            contactType: 'contact', note: 'Discussed a test drive' }, options);
        expect(created.status).toBe(200);
        expect(created.data.successful).toBe(true);
        expect(created.data.logId).toBe(createdBody.callId);

        const fetched = await client.get('/callLog', { ...options, params: { ...options.params, sessionIds: call.sessionId, requireDetails: true } });
        expect(fetched.status).toBe(200);
        expect(JSON.stringify(fetched.data)).toContain('Discussed a test drive');

        api().post(`${prefix}/telephony/save-call-update`, body => body.callId === createdBody.callId
            && body.summary.includes('Confirmed Saturday') && body.crmCustomerId === customerId).query(true).reply(200, {});
        api().post(`${prefix}/customers/${customerId}/note`).query(true).reply(200, {});
        const updated = await client.patch('/callLog', { telephonySessionId: call.telephonySessionId, sessionId: call.sessionId,
            note: 'Confirmed Saturday', duration: 150 }, options);
        expect(updated.status).toBe(200);
        expect(updated.data.successful).toBe(true);

        for (const id of ['drivecentric-sms-1', 'drivecentric-sms-2']) {
            api().post(`${prefix}/telephony/save-text-message`, body => body.messageId === id && body.crmCustomerId === customerId).query(true).reply(200, {});
            const response = await client.post('/messageLog', { contactId: customerId, contactName: 'Pat Customer', contactType: 'contact', logInfo: {
                conversationId: 'drivecentric-conversation', conversationLogId: 'drivecentric-conversation-date',
                correspondents: [{ phoneNumber: '+14155551234' }], messages: [{ id, type: 'SMS', direction: 'Outbound',
                    creationTime: '2026-10-21T10:00:00.000Z', from: { phoneNumber: '+14155550001' },
                    to: [{ phoneNumber: '+14155551234' }], subject: 'See you Saturday' }]
            } }, options);
            expect(response.status).toBe(200);
            expect(response.data.successful).toBe(true);
        }
        expect(await MessageLogModel.count({ where: { userId } })).toBe(2);
    });
});

export {};
