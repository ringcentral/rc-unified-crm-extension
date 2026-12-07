const nock = require('nock');
const drivecentric = require('../../src/connectors/drivecentric');
const { CacheModel } = require('@app-connect/core/models/cacheModel');
const { UserModel } = require('@app-connect/core/models/userModel');
const { AdminConfigModel } = require('@app-connect/core/models/adminConfigModel');
const { AccountDataModel } = require('@app-connect/core/models/accountDataModel');
const { MessageLogModel } = require('@app-connect/core/models/messageLogModel');
const { connectorRegistry } = require('@app-connect/core');
const logCore = require('@app-connect/core/handlers/log');
const { createMockUser, createMockCallLog, createMockMessage } = require('../fixtures/connectorMocks');

describe('DriveCentric Partner API v2 connector', () => {
    const base = 'https://preprod-partnerapigateway.drivecentric.io';
    const store = '11111111-1111-4111-8111-111111111111';
    const crmUserId = '22222222-2222-4222-8222-222222222222';
    const customerId = '33333333-3333-4333-8333-333333333333';
    const otherUserId = '44444444-4444-4444-8444-444444444444';
    const prefix = `/api/stores/${store}`;
    const contactInfo = { id: customerId, name: 'John Smith' };
    const staff = { identifiers: [{ entity: 'DriveCentric', type: 'CrmId', value: crmUserId }],
        firstName: 'Alex', lastName: 'Sales', email: 'alex@example.com', storeId: store };
    let user;
    let sequence = 0;
    const previousEnv = { ...process.env };

    function token(expiresInSeconds = 3600) {
        return nock(base).post('/api/authentication/token', {
            clientId: process.env.DRIVECENTRIC_CLIENT_ID, clientSecret: 'test-secret'
        }).query({ 'api-version': '2' }).reply(200, { idToken: 'partner-token', expiresInSeconds });
    }

    function api() { return nock(base).matchHeader('authorization', 'Bearer partner-token'); }
    function query(extra = {}) { return { 'api-version': '2', ...extra }; }
    function calls(bodyMatcher = (_body) => true) {
        return api().post(`${prefix}/telephony/save-call-update`, bodyMatcher).query(query());
    }
    function notes() { return api().post(`${prefix}/customers/${customerId}/note`).query(query()); }
    async function createCall(overrides = {}) {
        return drivecentric.createCallLog({ user, contactInfo, callLog: createMockCallLog(), ...overrides });
    }
    function sms(overrides = {}) {
        return { user, contactInfo, message: createMockMessage({ type: 'SMS' }), ...overrides };
    }

    beforeEach(async () => {
        jest.restoreAllMocks();
        nock.cleanAll();
        process.env.DRIVECENTRIC_CLIENT_ID = `test-client-${sequence++}`;
        process.env.DRIVECENTRIC_CLIENT_SECRET = 'test-secret';
        process.env.DRIVECENTRIC_API_BASE_URL = base;
        user = createMockUser({ id: 'drivecentric-integration-user', platform: 'drivecentric',
            accessToken: 'drivecentric-connected', platformAdditionalInfo: { storeId: store, crmUserId } });
        await CacheModel.destroy({ where: { userId: user.id } });
    });

    afterEach(() => {
        expect(nock.pendingMocks()).toEqual([]);
        nock.cleanAll();
    });

    afterAll(async () => {
        await CacheModel.destroy({ where: { userId: user.id } });
        for (const name of ['DRIVECENTRIC_CLIENT_ID', 'DRIVECENTRIC_CLIENT_SECRET', 'DRIVECENTRIC_API_BASE_URL']) {
            if (previousEnv[name] === undefined) delete process.env[name];
            else process.env[name] = previousEnv[name];
        }
    });

    test('uses API-key setup with server-managed bearer tokens and plain text logs', () => {
        expect(drivecentric.getAuthType()).toBe('apiKey');
        expect(drivecentric.getBasicAuth()).toBe('');
        expect(drivecentric.getLogFormatType()).toBe('text/plain');
        expect(drivecentric.getOauthInfo().accessTokenUri).toBe(`${base}/api/authentication/token`);
    });

    test('validates the selected user in the store and stores no partner credentials', async () => {
        token();
        api().get(`${prefix}/user/search`).query(query({ crmId: crmUserId, showInactive: false, offset: 0 }))
            .reply(200, { data: [staff] });
        const result = await drivecentric.getUserInfo({ additionalInfo: { storeId: store, crmUserId } });
        expect(result).toMatchObject({ successful: true, platformUserInfo: {
            id: `${store}-${crmUserId}-drivecentric`, name: 'Alex Sales', overridingApiKey: 'drivecentric-connected',
            platformAdditionalInfo: { storeId: store, crmUserId }
        } });
        expect(JSON.stringify(result)).not.toContain('test-secret');
    });

    test('returns a friendly login failure for malformed IDs without making a request', async () => {
        expect(await drivecentric.getUserInfo({ additionalInfo: { storeId: 'invalid', crmUserId } }))
            .toMatchObject({ successful: false, returnMessage: { messageType: 'warning' } });
    });

    test('rejects a user not present in the store', async () => {
        token();
        api().get(`${prefix}/user/search`).query(true).reply(200, { data: [] });
        expect((await drivecentric.getUserInfo({ additionalInfo: { storeId: store, crmUserId } })).successful).toBe(false);
    });

    test('pages users by 50 and shares a token across requests', async () => {
        token();
        api().get(`${prefix}/user/list`).query(query({ offset: 0, showInactive: false })).reply(200, { data: Array(50).fill(staff) });
        api().get(`${prefix}/user/list`).query(query({ offset: 50, showInactive: false })).reply(200, { data: [{ ...staff, firstName: 'Sam' }] });
        const users = await drivecentric.getUserList({ user });
        expect(users).toHaveLength(51);
        expect(users[50]).toMatchObject({ id: crmUserId, name: 'Sam Sales', email: staff.email });
    });

    test('loads dynamic managed user options before login', async () => {
        token();
        api().get(`${prefix}/user/list`).query(true).reply(200, { data: [staff] });
        expect(await drivecentric.getManagedAuthOptions({ fieldConst: 'crmUserId', accountValues: { storeId: store } }))
            .toEqual([{ value: crmUserId, label: 'Alex Sales (alex@example.com)' }]);
        expect(await drivecentric.getManagedAuthOptions({ fieldConst: 'other', accountValues: {} })).toEqual([]);
    });

    test('does not mistake a DMS GUID for a CRM GUID', async () => {
        token();
        api().get(`${prefix}/user/list`).query(true).reply(200, { data: [{ ...staff, identifiers: [{ type: 'DmsId', value: crmUserId }] }] });
        await expect(drivecentric.getUserList({ user })).rejects.toThrow('unambiguous CRM GUID');
    });

    test('refreshes the token before expiry', async () => {
        const clock = jest.spyOn(Date, 'now');
        const now = Date.now();
        clock.mockReturnValue(now);
        token();
        api().get(`${prefix}/customers`).query(true).twice().reply(200, { customers: [] });
        await drivecentric.findContactWithName({ user, name: 'Alex' });
        clock.mockReturnValue(now + 3550000);
        token();
        await drivecentric.findContactWithName({ user, name: 'Alex' });
    });

    test('coalesces concurrent token exchanges', async () => {
        token();
        api().get(`${prefix}/customers`).query(true).twice().reply(200, { customers: [] });
        await Promise.all([1, 2].map(() => drivecentric.findContactWithName({ user, name: 'Alex' })));
    });

    test('fails closed on malformed token responses and untrusted API origins', async () => {
        nock(base).post('/api/authentication/token').query(true).reply(200, { idToken: 'bad', expiresInSeconds: 0 });
        await expect(drivecentric.findContactWithName({ user, name: 'Alex' })).rejects.toThrow('invalid token');
        process.env.DRIVECENTRIC_API_BASE_URL = 'https://untrusted.example';
        expect(() => drivecentric.getOauthInfo()).toThrow('HTTPS DriveCentric');
    });

    test('requires configured partner credentials', () => {
        delete process.env.DRIVECENTRIC_CLIENT_SECRET;
        expect(() => drivecentric.getOauthInfo()).toThrow('not configured');
    });

    test('discards a rejected bearer token so a manual retry obtains a fresh one', async () => {
        token();
        api().get(`${prefix}/customers`).query(true).reply(401, {});
        await expect(drivecentric.findContactWithName({ user, name: 'Alex' })).rejects.toThrow();
        token();
        api().get(`${prefix}/customers`).query(true).reply(200, { customers: [] });
        expect((await drivecentric.findContactWithName({ user, name: 'Alex' })).successful).toBe(true);
    });

    test('normalizes phone searches, pages customers, deduplicates and tracks limits', async () => {
        token();
        const customer = { id: customerId, firstName: 'John', lastName: 'Smith', companyName: 'Example',
            deal: { id: 'deal-1' }, communicationPreference: { text: false } };
        api().get(`${prefix}/customers`).query(query({ phone: '4155551234', offset: 0 }))
            .reply(200, { customers: Array(50).fill(customer) });
        api().get(`${prefix}/customers`).query(query({ phone: '4155551234', offset: 50 }))
            .reply(200, { customers: [customer] }, { 'x-ratelimit-remaining': '42' });
        const result = await drivecentric.findContact({ user, phoneNumber: '(415) 555-1234' });
        expect(result.matchedContactInfo).toHaveLength(1);
        expect(result.matchedContactInfo[0]).toMatchObject({ id: customerId, name: 'John Smith',
            additionalInfo: { deals: [{ id: 'deal-1' }], communicationPreference: { text: false } } });
        expect(result.extraDataTracking.ratelimitRemaining).toBe('42');
    });

    test('skips extensions and blank name searches', async () => {
        expect((await drivecentric.findContact({ user, phoneNumber: '101', isExtension: true })).matchedContactInfo).toEqual([]);
        expect((await drivecentric.findContact({ user, phoneNumber: '101', isExtension: 'true' })).matchedContactInfo).toEqual([]);
        expect((await drivecentric.findContactWithName({ user, name: ' ' })).matchedContactInfo).toEqual([]);
        await expect(drivecentric.findContact({ user, phoneNumber: 'bad' })).rejects.toThrow('valid phone');
    });

    test('searches by first and last name', async () => {
        token();
        api().get(`${prefix}/customers`).query(query({ firstName: 'Mary', lastName: 'van Smith', offset: 0 }))
            .reply(200, { customers: [{ id: customerId, companyName: 'Company' }] });
        expect((await drivecentric.findContactWithName({ user, name: ' Mary van Smith ' })).matchedContactInfo[0].name).toBe('Company');
    });

    test('creates an individual customer without a deal or consent changes', async () => {
        token();
        api().post(`${prefix}/customers`, { customer: { customerType: 'Individual', firstName: 'Mary', lastName: 'Smith',
            phones: [{ value: '4155551234', type: 'Mobile' }] } }).query(query())
            .reply(201, { customer: { id: customerId, firstName: 'Mary', lastName: 'Smith', deal: null } });
        expect((await drivecentric.createContact({ user, phoneNumber: '(415) 555-1234', newContactName: 'Mary Smith' })).contactInfo.id).toBe(customerId);
        await expect(drivecentric.createContact({ user, phoneNumber: '+14155551234', newContactName: 'Mary' })).rejects.toThrow('first and last name');
    });

    test('rejects numbers outside the +1 numbering plan before creating a customer', async () => {
        await expect(drivecentric.createContact({ user, phoneNumber: '+442079460958', newContactName: 'Mary Smith' }))
            .rejects.toThrow('10-digit North American phone number');
    });

    test('rejects malformed pagination instead of reporting no matches', async () => {
        token();
        api().get(`${prefix}/customers`).query(true).reply(200, {});
        await expect(drivecentric.findContactWithName({ user, name: 'Mary' })).rejects.toThrow('invalid paginated');
    });

    test('saves a completed call and the same composed summary on the customer timeline', async () => {
        token();
        let body;
        calls(value => { body = value; return true; }).reply(200, {});
        notes().reply(200, { noteId: 'note-1' });
        const result = await createCall({ note: 'Test note', composedLogDetails: '- Agent notes: Test note\n- Duration: 5 minutes', transcript: 'Transcript' });
        expect(body).toMatchObject({ crmCustomerId: customerId, crmUserId, direction: 'outbound',
            sourcePhoneNumber: '4155551234', destinationPhoneNumber: '4155555678', status: 'CallCompleted',
            duration: 300, startTime: '2024-01-15T10:00:00.000Z', callResult: 'PhoneConversation', transcript: 'Transcript' });
        expect(result.logId).toMatch(/^[\da-f-]{36}$/);
        expect(await drivecentric.getCallLog({ user, callLogId: result.logId })).toMatchObject({ callLogInfo: {
            note: 'Test note', fullBody: body.summary, contactName: 'John Smith', fullLogResponse: { body }
        } });
    });

    test('reuses a stable call GUID across retries and creates only one matching timeline note', async () => {
        token();
        const bodies: any[] = [];
        calls(body => { bodies.push(body); return true; }).twice().reply(200, {});
        notes().reply(200, {});
        const first = await createCall({ composedLogDetails: 'Summary' });
        const second = await createCall({ composedLogDetails: 'Summary' });
        expect(first.logId).toBe(second.logId);
        expect(bodies).toHaveLength(2);
    });

    test('updates from the saved snapshot and attaches only raw HTTPS recording downloads', async () => {
        token();
        calls().reply(200, {});
        const created = await createCall();
        const saved = await CacheModel.findOne({ where: { userId: user.id, cacheKey: 'drivecentric-call' } });
        await saved.update({ data: { ...saved.data, body: {
            ...saved.data.body, sourcePhoneNumber: '+14155551234', destinationPhoneNumber: '+14155555678'
        } } });
        calls(body => body.callId === created.logId && body.status === 'RecordingAvailable'
            && body.sourcePhoneNumber === '4155551234' && body.destinationPhoneNumber === '4155555678'
            && body.crmCustomerId === customerId && body.recordingUrl === 'https://media.example/audio.mp3?signature=temporary'
            && body.summary === 'Updated summary' && body.duration === 42).reply(200, {});
        notes().reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog: { thirdPartyLogId: created.logId },
            composedLogDetails: 'Updated summary', note: 'Updated note', duration: 42,
            recordingDownloadLink: 'https://media.example/audio.mp3?signature=temporary' });
        expect((await drivecentric.getCallLog({ user, callLogId: created.logId })).callLogInfo.note).toBe('Updated note');
        calls(body => body.status === 'CallCompleted' && !body.recordingUrl && body.callResult === 'AppointmentSet').reply(200, {});
        await drivecentric.upsertCallDisposition({ user, existingCallLog: { thirdPartyLogId: created.logId }, dispositions: { callResult: 'AppointmentSet' } });
    });

    test('keeps recording player links out of the recordingUrl field and honors inclusion settings', async () => {
        token();
        user.userSettings = { addCallLogAiNote: { value: false }, addCallLogTranscript: { value: false }, addCallLogRecording: { value: false } };
        calls(body => body.summary === '' && body.transcript === '' && !body.recordingUrl).twice().reply(200, {});
        const created = await createCall({ aiNote: 'Do not include', transcript: 'Private transcript' });
        await drivecentric.updateCallLog({ user, existingCallLog: { thirdPartyLogId: created.logId },
            recordingLink: 'https://player.example/recording', recordingDownloadLink: 'https://media.example/audio.mp3' });
    });

    test('returns call success with a warning when the separate timeline note fails', async () => {
        token();
        calls().reply(200, {});
        notes().reply(500, {});
        const result = await createCall({ composedLogDetails: 'Summary' });
        expect(result.logId).toBeTruthy();
        expect(result.returnMessage.messageType).toBe('warning');
    });

    test('updates disposition using the same call GUID', async () => {
        token();
        calls().reply(200, {});
        const result = await createCall();
        calls(body => body.callId === result.logId && body.callResult === 'AppointmentSet').reply(200, {});
        await drivecentric.upsertCallDisposition({ user, existingCallLog: { thirdPartyLogId: result.logId }, dispositions: { callResult: 'AppointmentSet' } });
        await expect(drivecentric.upsertCallDisposition({ user, existingCallLog: {}, dispositions: { callResult: 'bad' } })).rejects.toThrow('supported');
    });

    test('preserves the saved call result when a disposition has no result selection', async () => {
        token();
        calls(body => body.callResult === 'AppointmentSet').reply(200, {});
        const { logId } = await createCall({ additionalSubmission: { callResult: 'AppointmentSet' } });
        const existingCallLog = { thirdPartyLogId: logId };

        for (const dispositions of [{ note: '' }, { callResult: null }, { callResult: '' }]) {
            await expect(drivecentric.upsertCallDisposition({ user, existingCallLog, dispositions })).resolves.toEqual({ logId });
        }
        const { callLogInfo } = await drivecentric.getCallLog({ user, callLogId: logId });
        expect(callLogInfo.dispositions.callResult).toBe('AppointmentSet');
    });

    test('fails explicitly when the local call snapshot is unavailable', async () => {
        await expect(drivecentric.getCallLog({ user, callLogId: customerId })).rejects.toThrow('no call-read endpoint');
    });

    test('rejects invalid direction, duration and missing stable call identities', async () => {
        await expect(createCall({ callLog: createMockCallLog({ direction: 'invalid' }) })).rejects.toThrow('direction');
        await expect(createCall({ callLog: createMockCallLog({ duration: -1 }) })).rejects.toThrow('non-negative');
        await expect(createCall({ callLog: {} })).rejects.toThrow('stable RingCentral');
    });

    test('does not submit a call whose source is missing or ambiguous', async () => {
        const callLog = createMockCallLog({ from: { extensionNumber: '101' } });
        const firstLeg = { direction: callLog.direction, from: { phoneNumber: '+14155551234' }, to: callLog.to };
        const secondLeg = { ...firstLeg, from: { phoneNumber: '+14155550001' } };
        for (const legs of [[], [firstLeg, secondLeg]]) {
            const result = await createCall({ callLog: { ...callLog, legs } });
            expect(result.logId).toBeUndefined();
            expect(result.returnMessage).toMatchObject({ messageType: 'warning', message: expect.stringContaining('source') });
        }
    });

    test('resolves assigned CRM users from admin mappings', async () => {
        jest.spyOn(AdminConfigModel, 'findByPk').mockResolvedValue({ userMappings: [{ rcExtensionId: ['101', '102'], crmUserId: otherUserId }] });
        token();
        calls(body => body.crmUserId === otherUserId).reply(200, {});
        await createCall({ hashedAccountId: 'hashed-account', additionalSubmission: { isAssignedToUser: true, adminAssignedUserRcId: '102' } });
    });

    test('resolves assigned tokens only within the same CRM store and RingCentral account', async () => {
        jest.spyOn(jwtModule(), 'decodeJwt').mockReturnValue({ id: 'assigned-user' });
        jest.spyOn(UserModel, 'findByPk').mockResolvedValue({ ...user, platformAdditionalInfo: { storeId: store, crmUserId: otherUserId } });
        token();
        calls(body => body.crmUserId === otherUserId).reply(200, {});
        await createCall({ additionalSubmission: { isAssignedToUser: true, adminAssignedUserToken: 'token' } });
        UserModel.findByPk.mockResolvedValue({ ...user, rcAccountId: 'different-account' });
        await expect(createCall({ additionalSubmission: { isAssignedToUser: true, adminAssignedUserToken: 'token' } })).rejects.toThrow('No DriveCentric user mapping');
    });

    test('logs individual SMS and suppresses repeated submissions with the persistent ledger', async () => {
        token();
        api().post(`${prefix}/telephony/save-text-message`, body => body.crmCustomerId === customerId && body.crmUserId === crmUserId
            && body.direction === 'inbound' && body.body === 'Test message content').query(query()).reply(200, {});
        expect((await drivecentric.createMessageLog(sms())).logId).toBe('message-123');
        expect((await drivecentric.createMessageLog(sms())).logId).toBe('message-123');
    });

    test('logs a later conversation message as its own record and carries a raw MMS image URL', async () => {
        token();
        api().post(`${prefix}/telephony/save-text-message`, body => body.messageId === 'message-2'
            && body.mediaUrls[0] === 'https://media.example/image.png?signature=temporary').query(query()).reply(200, {});
        expect((await drivecentric.updateMessageLog(sms({ message: createMockMessage({ id: 'message-2' }),
            existingMessageLog: { thirdPartyLogId: 'message-1' }, imageDownloadLink: 'https://media.example/image.png?signature=temporary' }))).logId).toBe('message-2');
    });

    test('claims concurrent messages without locking SQLite or posting duplicates', async () => {
        token();
        const ids = ['concurrent-1', 'concurrent-2'];
        const messages = ids.map(id => sms({ message: createMockMessage({ type: 'SMS', id }) }));
        for (const id of ids) {
            api().post(`${prefix}/telephony/save-text-message`, body => body.messageId === id).query(query()).reply(200, {});
        }
        const results = await Promise.all(messages.map(params => drivecentric.createMessageLog(params)));
        expect(results.map(result => result.logId)).toEqual(ids);
        await expect(drivecentric.createMessageLog(messages[0])).resolves.toMatchObject({ logId: ids[0] });
    });

    test('does not replay a message after an uncertain remote failure', async () => {
        token();
        api().post(`${prefix}/telephony/save-text-message`).query(query()).reply(500, {});
        await expect(drivecentric.createMessageLog(sms())).rejects.toThrow();
        await expect(drivecentric.createMessageLog(sms())).rejects.toThrow('outcome is unknown');
    });

    test('allows retry after an explicit API rejection', async () => {
        token();
        api().post(`${prefix}/telephony/save-text-message`).query(query()).reply(429, {});
        await expect(drivecentric.createMessageLog(sms())).rejects.toThrow();
        api().post(`${prefix}/telephony/save-text-message`).query(query()).reply(200, {});
        expect((await drivecentric.createMessageLog(sms())).logId).toBe('message-123');
    });

    test('reuses the note ID when the same selected messages are retried in a different order', async () => {
        token();
        notes().reply(200, { noteId: 'selected-sms-note' });
        const messages = ['selected-1', 'selected-2'].map(id => createMockMessage({ type: 'SMS', id }));
        const params = { user, contactInfo, messages, sharedSMSLogContent: { subject: 'SMS history', body: 'Two messages' } };
        await expect(drivecentric.createMessageLog(params)).resolves.toMatchObject({ logId: 'selected-sms-note' });
        await expect(drivecentric.createMessageLog({ ...params, messages: [...messages].reverse() }))
            .resolves.toMatchObject({ logId: 'selected-sms-note' });
    });

    test('saves selected SMS from App Connect as one chronological customer note', async () => {
        const { id: userId, platform, rcAccountId, accessToken, platformAdditionalInfo } = user;
        await AccountDataModel.sync();
        await UserModel.create({ id: userId, platform, rcAccountId, accessToken, platformAdditionalInfo });
        connectorRegistry.registerConnector(platform, drivecentric);
        const noteId = 'selected-app-connect-note';
        const messages = [
            { id: 'selected-app-newest', direction: 'Inbound', creationTime: '2026-12-07T10:02:00Z', subject: 'Selected reply' },
            { id: 'selected-app-skipped', direction: 'Outbound', creationTime: '2026-12-07T10:01:00Z', subject: 'Unselected message' },
            { id: 'selected-app-oldest', direction: 'Outbound', creationTime: '2026-12-07T10:00:00Z', subject: 'Selected first message' }
        ].map(message => ({ ...message, type: 'SMS' }));
        const expectedMapping = { 'selected-app-newest': noteId, 'selected-app-oldest': noteId };
        const incomingData = {
            contactId: customerId, contactName: contactInfo.name, contactType: 'contact',
            selectedMessageIds: Object.keys(expectedMapping),
            logInfo: { conversationId: 'selected-app-conversation', correspondents: [{ phoneNumber: '+14155551234' }], messages }
        };
        token();
        notes().reply(200, (_url, body) => {
            expect(body.pinned).toBe(false);
            expect(body.description).toMatch(/Selected first message[\s\S]*Selected reply/);
            expect(body.description).not.toContain('Unselected message');
            return { noteId };
        });

        try {
            const result = await logCore.createMessageLog({ userId, platform, incomingData });
            expect(result).toMatchObject({ successful: true, logId: noteId });
            expect(result.messageLogs).toEqual(expectedMapping);
            const matched = await logCore.getMessageLog({ userId, platform, messageIds: messages.map(message => message.id) });
            expect(matched.messageLogs).toEqual(expectedMapping);
            const retry = await logCore.createMessageLog({ userId, platform, incomingData });
            expect(retry.messageLogs).toEqual(expectedMapping);
        }
        finally {
            await MessageLogModel.destroy({ where: { userId } });
            await UserModel.destroy({ where: { id: userId } });
        }
    });

    test('rejects an MMS attachment in a selected message note', async () => {
        const message = createMockMessage({ type: 'MMS', attachments: [{ type: 'MmsAttachment', contentType: 'image/png' }] });
        await expect(drivecentric.createMessageLog({ user, contactInfo, messages: [message], sharedSMSLogContent: { body: 'History' } }))
            .rejects.toThrow('Log those messages individually');
    });

    test('rejects conversation summaries, fax, voicemail, missing IDs and group texts', async () => {
        await expect(drivecentric.createMessageLog(sms({ sharedSMSLogContent: { body: 'History' } }))).rejects.toThrow('individual SMS');
        await expect(drivecentric.createMessageLog(sms({ recordingLink: 'https://example.com/audio' }))).rejects.toThrow('individual SMS');
        await expect(drivecentric.createMessageLog(sms({ faxDocLink: 'https://example.com/fax' }))).rejects.toThrow('individual SMS');
        await expect(drivecentric.createMessageLog(sms({ message: createMockMessage({ id: '' }) }))).rejects.toThrow('stable RingCentral message');
        await expect(drivecentric.createMessageLog(sms({ message: createMockMessage({ to: [{}, {}] }) }))).rejects.toThrow('exactly one');
        await expect(drivecentric.createMessageLog(sms({ message: createMockMessage({ attachments: [{ type: 'MmsAttachment', contentType: 'video/mp4' }] }) }))).rejects.toThrow('one image');
        await expect(drivecentric.createMessageLog(sms({ message: createMockMessage({ attachments: [{ type: 'MmsAttachment', contentType: 'image/png' }] }) }))).rejects.toThrow('raw download');
        await expect(drivecentric.createMessageLog(sms({ imageDownloadLink: 'http://media.example/image.png' }))).rejects.toThrow('HTTPS');
    });

    test('chunks agent-line updates into batches of 25 and preserves partial failures', async () => {
        token();
        api().post(`${prefix}/telephony/agent-lines`, body => body.entries.length === 25).query(query())
            .reply(200, { successCount: 24, failures: [{ userId: crmUserId, failureReason: 'Not found' }] });
        api().post(`${prefix}/telephony/agent-lines`, { entries: [{ userId: otherUserId, agentLine: '' }] }).query(query())
            .reply(200, { successCount: 1, failures: [] });
        const result = await drivecentric.setAgentLines({ user, entries: [...Array(25).fill({ userId: crmUserId, agentLine: '14155551234' }),
            { userId: otherUserId, agentLine: null }] });
        expect(result).toMatchObject({ successful: false, successCount: 25, failures: [{ userId: crmUserId }] });
    });

    test('rejects empty or formatted agent-line batches before sending', async () => {
        await expect(drivecentric.setAgentLines({ user, entries: [] })).rejects.toThrow('At least one');
        await expect(drivecentric.setAgentLines({ user, entries: [{ userId: crmUserId, agentLine: '(415) 555-1234' }] })).rejects.toThrow('digits');
    });

    test('disconnects the local user without revoking shared partner credentials', async () => {
        await drivecentric.unAuthorize({ user });
        expect(user.accessToken).toBe('');
        expect(user.refreshToken).toBe('');
        expect(user.save).toHaveBeenCalled();
    });
});

function jwtModule() { return require('@app-connect/core/lib/jwt'); }

export {};
