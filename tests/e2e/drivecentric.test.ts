const nock = require('nock');
const { UserModel } = require('@app-connect/core/models/userModel');
const { CacheModel } = require('@app-connect/core/models/cacheModel');
const { MessageLogModel } = require('@app-connect/core/models/messageLogModel');
const { CallLogModel } = require('@app-connect/core/models/callLogModel');

describe('DriveCentric app-level lifecycle', () => {
    const base = 'https://preprod-partnerapigateway.drivecentric.io';
    const storeId = '55555555-5555-4555-8555-555555555555';
    const crmUserId = '66666666-6666-4666-8666-666666666666';
    const customerId = '77777777-7777-4777-8777-777777777777';
    const platform = 'drivecentric_test_local';
    const userId = `${storeId}-${crmUserId}-${platform}`;
    const prefix = `/api/stores/${storeId}`;
    const previousEnv = { ...process.env };
    let server;
    let client;
    let harness;

    beforeAll(async () => {
        process.env.DRIVECENTRIC_CLIENT_ID = 'e2e-drivecentric-client';
        process.env.DRIVECENTRIC_CLIENT_SECRET = 'e2e-drivecentric-secret';
        process.env.DRIVECENTRIC_API_BASE_URL = base;
        process.env.DRIVECENTRIC_PLATFORM_ID = platform;
        harness = require('./support/serverHarness');
        ({ server, client } = await harness.startServer());
    });

    afterAll(async () => {
        await CacheModel.destroy({ where: { userId } });
        await MessageLogModel.destroy({ where: { userId } });
        await harness.cleanE2EData({ userIds: [userId], rcAccountIds: ['drivecentric-e2e-account'] });
        await harness.stopServer(server);
        for (const key of ['DRIVECENTRIC_CLIENT_ID', 'DRIVECENTRIC_CLIENT_SECRET', 'DRIVECENTRIC_API_BASE_URL', 'DRIVECENTRIC_PLATFORM_ID']) {
            if (previousEnv[key] === undefined) delete process.env[key];
            else process.env[key] = previousEnv[key];
        }
    });

    afterEach(() => { expect(nock.pendingMocks()).toEqual([]); nock.cleanAll(); });

    test('registers both DriveCentric connector IDs without a local manifest', async () => {
        for (const platformName of ['drivecentric', platform]) {
            const interfaces = await client.get('/implementedInterfaces', { params: { platform: platformName } });
            expect(interfaces.status).toBe(200);
            expect(interfaces.data.getManagedAuthOptions).toBe(true);
            expect(interfaces.data.canResolveCallLogContact).toBe(true);
            const response = await client.get('/crmManifest', { params: { platformName } });
            expect(response.status).toBe(400);
        }
        const defaultResponse = await client.get('/crmManifest');
        expect(defaultResponse.status).toBe(200);
        expect(defaultResponse.data.platforms).not.toHaveProperty('drivecentric');
    });

    test('loads store users, logs in, creates a missing customer, and logs calls and SMS through the private profile', async () => {
        await CacheModel.destroy({ where: { userId } });
        await MessageLogModel.destroy({ where: { userId } });
        const rcAccountId = 'drivecentric-e2e-account';
        await harness.cleanE2EData({ userIds: [userId], rcAccountIds: [rcAccountId] });
        nock(base).post('/api/authentication/token', { clientId: 'e2e-drivecentric-client', clientSecret: 'e2e-drivecentric-secret' })
            .query({ 'api-version': '2' }).reply(200, { idToken: 'e2e-partner-token', expiresInSeconds: 3600 });
        const api = () => nock(base).matchHeader('authorization', 'Bearer e2e-partner-token');
        const storeUser = {
            identifiers: [{ type: 'CrmId', entity: 'DriveCentric', value: crmUserId }], firstName: 'Alex', lastName: 'Sales'
        };
        const rcAccessToken = 'e2e-drivecentric-rc-token';
        const connectorId = 'e2e-drivecentric-private-connector';
        const profile = { platform, connectorId, devRcAccountId: rcAccountId };
        const authFields = [
            { const: 'storeId', required: true, managed: true, managedScope: 'account', managedFieldType: 'input' },
            { const: 'crmUserId', required: true, managed: true, managedScope: 'user', managedFieldType: 'dynamic' }
        ];
        const manifest = { platforms: { [platform]: { auth: { apiKey: { page: { content: authFields } } } } } };
        nock('https://platform.ringcentral.com').matchHeader('authorization', `Bearer ${rcAccessToken}`)
            .get('/restapi/v1.0/account/~/extension/~').twice().reply(200, { id: 'extension-101', account: { id: rcAccountId } });
        nock('https://appconnect.labs.ringcentral.com').get(`/public-api/connectors/${connectorId}/manifest`)
            .query({ access: 'internal', type: 'connector', accountId: rcAccountId }).thrice().reply(200, manifest);
        api().get(`${prefix}/user/list`).query({ showInactive: 'false', offset: '0', 'api-version': '2' })
            .reply(200, { data: [storeUser] });
        const userOptions = await client.post('/admin/managedAuth/options', { fieldConst: 'crmUserId', accountValues: { storeId } }, {
            params: { ...profile, isPrivate: 'true' },
            headers: { 'X-RC-Access-Token': rcAccessToken }
        });
        expect(userOptions.status).toBe(200);
        expect(userOptions.data).toEqual([{ value: crmUserId, label: 'Alex Sales' }]);

        api().get(`${prefix}/user/search`).query(true).reply(200, { data: [storeUser] });
        const login = await client.post('/apiKeyLogin', { ...profile, isPrivate: true, hostname: 'app.drivecentric.com',
            additionalInfo: { storeId, crmUserId } }, { headers: { 'X-RC-Access-Token': rcAccessToken } });
        expect(login.status).toBe(200);
        expect(login.data.jwtToken).toBeTruthy();
        expect(await UserModel.findByPk(userId)).toMatchObject({ platform, rcAccountId });
        const options = { params: { jwtToken: login.data.jwtToken }, headers: { 'rc-account-id': 'e2e-drivecentric-hashed-account' } };

        const phoneNumber = '+14155551234';
        const lookupOptions = { ...options, params: { ...options.params, phoneNumber, isExtension: 'false' } };
        const lookupQuery = { phone: '4155551234', offset: '0', 'api-version': '2' };
        api().get(`${prefix}/customers`).query(lookupQuery).reply(200, { customers: [] });
        const noMatch = await client.get('/contact', lookupOptions);
        expect(noMatch.status).toBe(200);
        expect(noMatch.data.contact).toEqual([{
            id: 'createNewContact', name: 'Create new contact...', isNewContact: true
        }]);

        const customer = { id: customerId, firstName: 'Pat', lastName: 'Customer' };
        api().post(`${prefix}/customers`, { customer: {
            customerType: 'Individual', firstName: 'Pat', lastName: 'Customer',
            phones: [{ value: '4155551234', type: 'Mobile' }]
        } }).query({ 'api-version': '2' }).reply(201, { customer });
        const newContact = await client.post('/contact', { phoneNumber, newContactName: 'Pat Customer', newContactType: 'contact' }, options);
        expect(newContact.status).toBe(200);
        expect(newContact.data).toMatchObject({ successful: true, contact: { id: customerId } });

        const crmDealId = '88888888-8888-4888-8888-888888888888';
        api().get(`${prefix}/customers`).query(lookupQuery).reply(200, { customers: [] });
        api().post(`${prefix}/deal/upsert`, ({ deal }) => {
            expect(deal.customers).toEqual([expect.objectContaining({
                identifiers: expect.arrayContaining([{ type: 'CrmId', value: customerId }]),
                type: 'Individual', firstName: 'Pat', lastName: 'Customer'
            })]);
            return true;
        }).query({ 'api-version': '2' }).reply(200, { deal: {
            identifiers: [{ type: 'CrmId', value: crmDealId }],
            customers: [{ identifiers: [{ type: 'CrmId', value: customerId }] }]
        } });
        api().post(`${prefix}/customers/${customerId}/note`, body => body.pinned === true).query(true)
            .reply(200, { noteId: 'standalone-create-inbound-note' });
        api().post(`${prefix}/telephony/save-call-update`, body => body.direction === 'inbound' && body.crmCustomerId === customerId
            && body.status === 'Disconnected' && body.duration === 0 && body.callResult === 'PhoneConversation'
            && body.recordingUrl === 'https://media.example/inbound.mp3')
            .query(true).reply(200, {});
        const inbound = await client.post('/callLog', {
            contactId: newContact.data.contact.id, contactName: 'Pat Customer',
            logInfo: { id: 'standalone-create-inbound', sessionId: 'standalone-create-session',
                direction: 'Inbound', from: { phoneNumber }, to: { phoneNumber: '+14155550001' },
                recording: { link: 'https://media.example/inbound.mp3' },
                startTime: '2026-10-21T10:00:00.000Z', duration: 'pending', status: { code: 'Disconnected', rcc: false }, result: 'Call connected' }
        }, options);
        expect(inbound.data).toMatchObject({ successful: true, contactId: customerId });
        const savedInbound = await CacheModel.findOne({ where: { userId, cacheKey: 'drivecentric-call',
            data: { body: { callId: inbound.data.logId } } } });
        expect(savedInbound?.data.inbound).toMatchObject({ crmCustomerId: customerId, crmDealId, noteId: 'standalone-create-inbound-note' });

        api().get(`${prefix}/customers`).query(lookupQuery).reply(200, { customers: [customer] });
        const search = await client.get('/contact', lookupOptions);
        expect(search.status).toBe(200);
        expect(search.data.contact).toEqual([expect.objectContaining({ id: customerId })]);

        let createdBody;
        api().post(`${prefix}/telephony/save-call-update`, body => { createdBody = body; return true; }).query(true).reply(200, {});
        api().post(`${prefix}/customers/${customerId}/note`, body => body.description.includes('Discussed a test drive')).query(true).reply(200, {});
        const playerLink = 'https://ringcentral.github.io/ringcentral-media-reader/?media=https%3A%2F%2Fmedia.example%2Foutbound.mp3';
        const call = { id: 'drivecentric-call', telephonySessionId: 'drivecentric-telephony-session', sessionId: 'drivecentric-session',
            direction: 'Outbound', from: { extensionNumber: '101' }, to: { phoneNumber },
            legs: [{ direction: 'Outbound', from: { phoneNumber: '+14155550001' }, to: { phoneNumber } }],
            recording: { link: playerLink, downloadUrl: 'https://media.example/outbound.mp3?signature=temporary' },
            startTime: '2026-10-21T10:00:00.000Z', duration: 120, result: 'Call connected', status: { code: 'Answered' } };
        const created = await client.post('/callLog', { logInfo: call, contactId: newContact.data.contact.id, contactName: 'Pat Customer',
            contactType: 'contact', note: 'Discussed a test drive' }, options);
        expect(created.status).toBe(200);
        expect(created.data.successful).toBe(true);
        expect(created.data.returnMessage.message).toBe('Call logged in DriveCentric.');
        expect(created.data.logId).toBe(createdBody.callId);
        expect(createdBody).toMatchObject({ sourcePhoneNumber: '4155550001', destinationPhoneNumber: '4155551234' });
        expect(createdBody.status).toBe('Answered');
        expect(createdBody.recordingUrl).toBe(playerLink);

        const noteOnlyDisposition = await client.put('/callDisposition', {
            sessionId: call.sessionId, dispositions: { note: '' }
        }, options);
        expect(noteOnlyDisposition.status).toBe(200);
        expect(noteOnlyDisposition.data.successful).toBe(true);

        const fetched = await client.get('/callLog', { ...options, params: { ...options.params, sessionIds: call.sessionId, requireDetails: true } });
        expect(fetched.status).toBe(200);
        expect(JSON.stringify(fetched.data)).toContain('Discussed a test drive');

        api().post(`${prefix}/telephony/save-call-update`, body => body.callId === createdBody.callId
            && body.status === 'RecordingAvailable' && body.summary.includes('Confirmed Saturday') && body.crmCustomerId === customerId
            && body.recordingUrl === 'https://media.example/updated.mp3')
            .query(true).reply(200, {});
        api().post(`${prefix}/customers/${customerId}/note`).query(true).reply(200, {});
        const updated = await client.patch('/callLog', { telephonySessionId: call.telephonySessionId, sessionId: call.sessionId,
            note: 'Confirmed Saturday', duration: 150, recordingUrl: 'https://media.example/updated.mp3' }, options);
        expect(updated.status).toBe(200);
        expect(updated.data.successful).toBe(true);
        expect(updated.data.returnMessage.message).toBe('Call updated in DriveCentric.');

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

    test('resolves inbound callers and pins only the configured details before the first call update', async () => {
        await CacheModel.destroy({ where: { userId } });
        const rcAccountId = 'drivecentric-e2e-account';
        const inboundClientId = 'e2e-drivecentric-inbound-client';
        process.env.DRIVECENTRIC_CLIENT_ID = inboundClientId;
        await UserModel.upsert({ id: userId, platform, rcAccountId, accessToken: 'drivecentric-connected',
            platformAdditionalInfo: { storeId, crmUserId } });
        const jwtToken = harness.generateJwt({ id: userId, platform });
        nock(base).post('/api/authentication/token', { clientId: inboundClientId, clientSecret: 'e2e-drivecentric-secret' })
            .query({ 'api-version': '2' }).reply(200, { idToken: 'e2e-inbound-token', expiresInSeconds: 3600 });
        const api = () => nock(base).matchHeader('authorization', 'Bearer e2e-inbound-token');
        const version = { 'api-version': '2' };
        const phone = '4155550123';
        const crmDealId = '88888888-8888-4888-8888-888888888888';
        const anotherCustomerId = '99999999-9999-4999-8999-999999999999';
        const customer = { id: customerId, firstName: 'Pat', lastName: 'Caller' };
        const anotherCustomer = { id: anotherCustomerId, firstName: 'Sam', lastName: 'Caller' };
        const longNote = `Discussed a test drive. ${'Extra context & details. '.repeat(50)}End of rep note`;
        let customerPartnerId;
        let unmatchedDealPartnerId;

        const logInbound = (name, selectedCustomerId?) => client.post('/callLog', {
            contactId: selectedCustomerId,
            contactName: 'Pat Caller',
            logInfo: {
                id: `inbound-${name}`, sessionId: `inbound-session-${name}`, telephonySessionId: `inbound-telephony-${name}`,
                direction: 'Inbound', from: { name: 'Pat Caller', phoneNumber: `+1${phone}` },
                to: { name: 'Alex Agent', phoneNumber: '+14155550001' },
                startTime: '2026-10-21T10:00:00.000Z', duration: 120, result: 'Connected'
            }, note: name === 'new' ? longNote : 'Discussed a test drive'
        }, { params: { jwtToken } });

        const lookupByName = () => api().get(`${prefix}/customers`).query({ ...version, firstName: 'Pat', lastName: 'Caller', offset: '0' });
        for (const { name, matches, selection } of [
            { name: 'new', matches: [], selection: 'createNewContact' },
            { name: 'single', matches: [customer], selection: undefined },
            { name: 'returning-customer', matches: [customer], selection: customerId },
            { name: 'multiple', matches: [anotherCustomer, customer], selection: customerId },
            { name: 'found-by-name', matches: [anotherCustomer], selection: customerId }
        ]) {
            const includeSessionId = name === 'single';
            await UserModel.update({ userSettings: { addCallSessionId: { value: includeSessionId },
                addRingCentralUserName: { value: false }, addRingCentralNumber: { value: false } } }, { where: { id: userId } });
            const lookup = () => api().get(`${prefix}/customers`).query({ ...version, phone, offset: '0' }).reply(200, { customers: matches });
            if (name === 'multiple') {
                lookup();
                const unresolved = await logInbound('multiple');
                expect(unresolved.data).toMatchObject({ successful: false, returnMessage: { message: expect.stringContaining('Select the customer') } });
            }
            lookup();
            if (name === 'found-by-name') {
                lookupByName().reply(200, { customers: [{ ...customer, phones: [{ value: '+14155550099' }] }] });
                const mismatch = await logInbound(name, selection);
                expect(mismatch.data).toMatchObject({ successful: false,
                    returnMessage: { message: expect.stringContaining('did not match the inbound number') } });
                lookup();
                lookupByName().reply(200, { customers: [{ ...customer, phones: [{ value: '(415) 555-0123' }] }] });
            }
            const order: string[] = [];
            let dealPartnerId;
            api().post(`${prefix}/deal/upsert`).query(version).reply(200, (_uri, { deal }) => {
                order.push('deal');
                dealPartnerId = deal.identifiers[0].value;
                const buyer = deal.customers[0];
                expect(deal).toMatchObject({ stage: 'Lead', source: { type: 'Phone' } });
                if (!matches.length) {
                    unmatchedDealPartnerId = dealPartnerId;
                    customerPartnerId = buyer.identifiers[0].value;
                    expect(buyer).toEqual({
                        identifiers: [{ type: 'PartnerId', value: customerPartnerId }], isPrimaryBuyer: true,
                        type: 'Individual', firstName: 'Pat', lastName: 'Caller', phones: [{ type: 'Mobile', value: phone }]
                    });
                } else {
                    expect(dealPartnerId).not.toBe(unmatchedDealPartnerId);
                    expect(buyer).toEqual({
                        identifiers: [{ type: 'PartnerId', value: customerPartnerId }, { type: 'CrmId', value: customerId }],
                        isPrimaryBuyer: true, type: 'Individual', firstName: 'Pat', lastName: 'Caller'
                    });
                }
                return { deal: { identifiers: [{ type: 'CrmId', value: crmDealId }], customers: [{ identifiers: [
                    { type: 'PartnerId', value: customerPartnerId }, { type: 'CrmId', value: customerId }
                ] }] } };
            });
            const noteId = `pinned-note-${name}`;
            if (name === 'new') {
                api().post(`${prefix}/customers/${customerId}/note`).query(version).reply(400, () => {
                    order.push('note-rejected');
                    return { message: "Validation failed for these properties: 'Description'" };
                });
                expect((await logInbound(name, selection)).data).toMatchObject({ successful: false,
                    returnMessage: { message: 'DriveCentric rejected the pinned note description. The call was not saved.' } });
            }
            api().post(`${prefix}/customers/${customerId}/note`).query(version).reply(200, (_uri, body) => {
                order.push('note');
                expect(body).toMatchObject({ pinned: true, description: expect.stringContaining('Discussed a test drive') });
                expect(body.description).toContain('<b>Call summary</b><br/>');
                expect(body.description).not.toMatch(/Call references|CRM ID|Partner ID|RingCentral user name|RingCentral number and extension/);
                expect(body.description.includes(`<b>- Session Id:</b> inbound-session-${name}`)).toBe(includeSessionId);
                expect(body.description).not.toContain(crmDealId);
                expect(body.description).not.toContain(dealPartnerId);
                expect(body.description).not.toContain(customerPartnerId);
                expect(body.description.length).toBeLessThanOrEqual(1000);
                if (name === 'new') expect(body.description).toMatch(/…$/u);
                return { noteId };
            });
            if (name === 'new') {
                api().post(`${prefix}/telephony/save-call-update`).query(version).reply(503, () => {
                    order.push('call-failed');
                    return {};
                });
                expect((await logInbound(name, selection)).data).toMatchObject({ successful: false });
            }
            api().post(`${prefix}/telephony/save-call-update`).query(version).reply(200, (_uri, body) => {
                order.push('call');
                expect(body).toMatchObject({ crmCustomerId: customerId, crmUserId, direction: 'inbound',
                    sourcePhoneNumber: phone, destinationPhoneNumber: '4155550001' });
                expect(body.summary).toContain(name === 'new' ? `- Note: ${longNote}` : '- Note: Discussed a test drive');
                return {};
            });
            const response = await logInbound(name, selection);
            expect(response.data).toMatchObject({ successful: true, contactId: customerId });
            expect(order).toEqual(name === 'new' ? ['deal', 'note-rejected', 'note', 'call-failed', 'call'] : ['deal', 'note', 'call']);
            expect(await CallLogModel.findOne({ where: { userId, thirdPartyLogId: response.data.logId } })).toMatchObject({ contactId: customerId });
            const savedNote = await CacheModel.findOne({ where: { userId, cacheKey: 'drivecentric-inbound-note', data: { noteId } } });
            expect(savedNote?.data.noteId).toBe(noteId);
        }
    });

    test('skips inbound and outbound timeline notes when all call details are disabled', async () => {
        await CacheModel.destroy({ where: { userId } });
        const clientId = 'e2e-drivecentric-settings-client';
        process.env.DRIVECENTRIC_CLIENT_ID = clientId;
        const disabledFields = ['addCallLogNote', 'addCallSessionId', 'addRingCentralUserName', 'addRingCentralNumber',
            'addCallLogSubject', 'addCallLogContactNumber', 'addCallLogDateTime', 'addCallLogDuration', 'addCallLogResult',
            'addCallLogRecording', 'addCallLogAiNote', 'addCallLogTranscript', 'addCallLogLegs', 'addRingCXDisposition',
            'addRingCXQueueOrCampaign', 'addCallLogRingSenseRecordingTranscript', 'addCallLogRingSenseRecordingSummary',
            'addCallLogRingSenseRecordingAIScore', 'addCallLogRingSenseRecordingBulletedSummary', 'addCallLogRingSenseRecordingLink'];
        await UserModel.upsert({ id: userId, platform, rcAccountId: 'drivecentric-e2e-account', accessToken: 'drivecentric-connected',
            platformAdditionalInfo: { storeId, crmUserId }, userSettings: Object.fromEntries(disabledFields.map(field => [field, { value: false }])) });
        nock(base).post('/api/authentication/token', { clientId, clientSecret: 'e2e-drivecentric-secret' })
            .query({ 'api-version': '2' }).reply(200, { idToken: 'e2e-settings-token', expiresInSeconds: 3600 });
        nock(base).matchHeader('authorization', 'Bearer e2e-settings-token')
            .post(`${prefix}/telephony/save-call-update`).query({ 'api-version': '2' }).reply(200, (_url, body) => {
                expect(body).toMatchObject({ crmCustomerId: customerId, crmUserId, direction: 'outbound',
                    sourcePhoneNumber: '4155550001', destinationPhoneNumber: '4155550123', status: 'CallCompleted',
                    startTime: '2026-10-21T10:00:00.000Z', duration: 120, callResult: 'PhoneConversation', summary: '', transcript: '' });
                expect(body).not.toHaveProperty('recordingUrl');
                return {};
            });

        const response = await client.post('/callLog', {
            contactId: customerId, contactName: 'Pat Caller', note: 'Private note', aiNote: 'Private AI note', transcript: 'Private transcript',
            ringSenseTranscript: 'RingSense transcript', ringSenseSummary: 'RingSense summary', ringSenseAIScore: 80,
            ringSenseBulletedSummary: 'RingSense bullets', ringSenseLink: 'https://example.com/ringsense',
            voicemailLink: 'https://example.com/voicemail',
            logInfo: {
                id: 'settings-call', sessionId: 'settings-session', direction: 'Outbound', customSubject: 'Private subject',
                from: { name: 'Alex Agent', phoneNumber: '+14155550001' }, to: { phoneNumber: '+14155550123' },
                startTime: '2026-10-21T10:00:00.000Z', duration: 120, result: 'Connected', status: 'CallCompleted',
                recording: { link: 'https://example.com/recording' }, legs: [{ direction: 'Outbound' }],
                ringcx: { disposition: { name: 'Private disposition' }, queue: { name: 'Private queue' } }
            }
        }, { params: { jwtToken: harness.generateJwt({ id: userId, platform }) } });
        expect(response.data).toMatchObject({ successful: true, returnMessage: { messageType: 'success' } });

        const api = () => nock(base).matchHeader('authorization', 'Bearer e2e-settings-token');
        const version = { 'api-version': '2' };
        const phone = '4155550123';
        const customerPartnerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const crmDealId = '88888888-8888-4888-8888-888888888888';
        api().get(`${prefix}/customers`).query({ ...version, phone, offset: '0' }).reply(200, { customers: [
            { id: customerId, firstName: 'Pat', lastName: 'Caller', identifiers: [{ type: 'PartnerId', value: customerPartnerId }] }
        ] });
        api().post(`${prefix}/deal/upsert`).query(version).reply(200, { deal: {
            identifiers: [{ type: 'CrmId', value: crmDealId }],
            customers: [{ identifiers: [{ type: 'PartnerId', value: customerPartnerId }, { type: 'CrmId', value: customerId }] }]
        } });
        api().post(`${prefix}/telephony/save-call-update`, body => body.direction === 'inbound' && body.crmCustomerId === customerId
            && body.summary === '' && body.transcript === '').query(version).reply(200, {});
        const inbound = await client.post('/callLog', {
            contactId: customerId, contactName: 'Pat Caller', note: 'Private note', aiNote: 'Private AI note', transcript: 'Private transcript',
            logInfo: { id: 'settings-inbound-call', sessionId: 'settings-inbound-session', direction: 'Inbound',
                from: { phoneNumber: `+1${phone}` }, to: { phoneNumber: '+14155550001' },
                startTime: '2026-10-21T10:00:00.000Z', duration: 120, result: 'Connected' }
        }, { params: { jwtToken: harness.generateJwt({ id: userId, platform }) } });
        expect(inbound.data).toMatchObject({ successful: true, contactId: customerId });
        const inboundSnapshot = await CacheModel.findOne({ where: { userId, cacheKey: 'drivecentric-call',
            data: { body: { callId: inbound.data.logId } } } });
        expect(inboundSnapshot?.data.inbound).toMatchObject({ crmCustomerId: customerId, crmDealId, customerPartnerId });
        expect(inboundSnapshot?.data.inbound).not.toHaveProperty('noteId');
    });
});

export {};
