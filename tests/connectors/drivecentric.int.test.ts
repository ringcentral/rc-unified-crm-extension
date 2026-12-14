const nock = require('nock');
const axios = require('axios');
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
        return drivecentric.createCallLog({ user, contactInfo, callLog: createMockCallLog({ recording: undefined }), ...overrides });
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
        delete process.env.DRIVECENTRIC_API_BASE_URL;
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

    test.each([['alex@example.com', 'alex@example.com'], [undefined, crmUserId]])(
        'uses the CRM email or ID when the user has no name (email %s)', async (email, expectedName) => {
            token();
            api().get(`${prefix}/user/search`).query(query({ crmId: crmUserId, showInactive: false, offset: 0 }))
                .reply(200, { data: [{ identifiers: staff.identifiers, email }] });
            await expect(drivecentric.getUserInfo({ additionalInfo: { storeId: store, crmUserId } }))
                .resolves.toMatchObject({ successful: true, platformUserInfo: { name: expectedName } });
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

    test('stops when every page is full at the supported pagination limit', async () => {
        const adapter = jest.fn(async config => ({
            config, status: 200, headers: {},
            data: config.method === 'post' ? { idToken: 'partner-token', expiresInSeconds: 3600 } : { data: Array(50).fill(staff) }
        }));
        jest.replaceProperty(axios.defaults, 'adapter', adapter);
        try {
            await expect(drivecentric.getUserList({ user })).rejects.toThrow('pagination exceeded the supported result size');
            expect(adapter).toHaveBeenCalledTimes(1001);
            expect(adapter).toHaveBeenLastCalledWith(expect.objectContaining({ params: expect.objectContaining({ offset: 49950 }) }));
        } finally {
            jest.restoreAllMocks();
        }
    });

    test('loads dynamic managed user options before login', async () => {
        token();
        api().get(`${prefix}/user/list`).query(true).reply(200, { data: [staff, { ...staff, firstName: 'Pat', email: undefined,
            identifiers: [{ type: 'CrmId', value: otherUserId }] }] });
        expect(await drivecentric.getManagedAuthOptions({ fieldConst: 'crmUserId', accountValues: { storeId: store } }))
            .toEqual([{ value: crmUserId, label: 'Alex Sales (alex@example.com)' }, { value: otherUserId, label: 'Pat Sales' }]);
        expect(await drivecentric.getManagedAuthOptions({ fieldConst: 'other', accountValues: {} })).toEqual([]);
        expect(await drivecentric.getManagedAuthOptions({ fieldConst: 'crmUserId', accountValues: {} })).toEqual([]);
    });

    test.each([
        ['a DMS ID', [{ type: 'DmsId', value: crmUserId }]],
        ['a CRM identifier with no value', [{ type: 'CrmId' }]],
        ['a user with no identifiers', undefined],
    ])('rejects %s when resolving a CRM user ID', async (_label, identifiers) => {
        token();
        api().get(`${prefix}/user/list`).query(true).reply(200, { data: [{ ...staff, identifiers }] });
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
        expect((await drivecentric.findContactWithName({ user })).matchedContactInfo).toEqual([]);
        await expect(drivecentric.findContact({ user, phoneNumber: 'bad' })).rejects.toThrow('valid phone');
    });

    test('offers contact creation when a phone search finds no customer', async () => {
        token();
        api().get(`${prefix}/customers`).query(query({ offset: 0, phone: '4155551234' })).reply(200, { customers: [] });
        await expect(drivecentric.findContact({ user, phoneNumber: '+14155551234' })).resolves.toMatchObject({
            successful: true,
            matchedContactInfo: [{ id: 'createNewContact', isNewContact: true }]
        });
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
        await expect(drivecentric.createContact({ user, phoneNumber: '+14155551234' })).rejects.toThrow('first and last name');
    });

    test('retains the submitted name in the recent customer cache when creation returns only an ID', async () => {
        token();
        api().post(`${prefix}/customers`).query(query()).reply(201, { customer: { id: customerId } });
        const result = await drivecentric.createContact({ user, phoneNumber: '+14155551234', newContactName: 'Mary van Smith' });
        expect(result.contactInfo).toMatchObject({ id: customerId, name: 'Customer' });
        const record = await CacheModel.findOne({ where: { userId: user.id, cacheKey: 'drivecentric-recent-customer' } });
        expect(record.data).toMatchObject({ id: customerId, firstName: 'Mary', lastName: 'van Smith' });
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

    test('sends a plain-text call summary and an HTML customer note', async () => {
        token();
        const summary = '- Agent notes: Discussed <trade-in> & financing\n- Duration: 5 minutes\n- AI Note:\n**Recap**\nCustomer asked about **trade-ins & financing**.\n**Tasks**\nCall back';
        const formattedSummary = '<b>Call summary</b><br/>'
            + '<b>- Agent notes:</b> Discussed &lt;trade-in&gt; &amp; financing<br/><b>- Duration:</b> 5 minutes<br/>'
            + '<b>- AI Note:</b><br/><b>Recap</b><br/>Customer asked about <b>trade-ins &amp; financing</b>.<br/><b>Tasks</b><br/>Call back';
        let body;
        calls(value => { body = value; return true; }).reply(200, {});
        notes().reply(200, (_url, payload) => {
            expect(payload).toEqual({ pinned: false, description: formattedSummary });
            return { noteId: 'note-1' };
        });
        const result = await createCall({ note: 'Test note', composedLogDetails: summary, transcript: 'Transcript' });
        expect(body).toMatchObject({ crmCustomerId: customerId, crmUserId, direction: 'outbound',
            sourcePhoneNumber: '4155551234', destinationPhoneNumber: '4155555678',
            duration: 300, startTime: '2024-01-15T10:00:00.000Z', callResult: 'PhoneConversation', summary, transcript: 'Transcript' });
        expect(body).not.toHaveProperty('status');
        expect(result.logId).toMatch(/^[\da-f-]{36}$/);
        expect(await drivecentric.getCallLog({ user, callLogId: result.logId })).toMatchObject({ callLogInfo: {
            note: 'Test note', fullBody: summary, contactName: 'John Smith', fullLogResponse: { body: { ...body, summary } }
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

    test('leaves status unset when a call update only supplies the result', async () => {
        token();
        calls(body => !('status' in body)).reply(200, {});
        const created = await createCall({ callLog: createMockCallLog({ telephonyStatus: 'OnHold', result: 'ResultInProgress', recording: undefined }) });
        const existingCallLog = { thirdPartyLogId: created.logId };

        calls(body => body.callId === created.logId && !('status' in body)).reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog, duration: 20, result: 'CallConnected' });

        calls(body => body.callId === created.logId && body.callResult === 'AppointmentSet' && !('status' in body)).reply(200, {});
        await drivecentric.upsertCallDisposition({ user, existingCallLog, dispositions: { callResult: 'AppointmentSet' } });

        calls(body => body.callId === created.logId && !('status' in body) && body.duration === 42).reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog, duration: 42, result: 'Call connected' });
    });

    test('forwards a supplied status string without changing its spelling or casing', async () => {
        token();
        calls(body => body.status === 'partnerStatus').reply(200, {});
        const created = await createCall({ callLog: createMockCallLog({ status: 'partnerStatus' }) });
        calls(body => body.callId === created.logId && body.status === 'nextStatus').reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog: { thirdPartyLogId: created.logId }, status: 'nextStatus' });
    });

    test('uses the party status ahead of the result and retains the duration while it is pending', async () => {
        token();
        calls(body => body.status === 'Answered' && body.duration === 0).reply(200, {});
        const created = await createCall({ callLog: createMockCallLog({
            status: { code: 'Answered' }, duration: 'pending', result: 'Call connected'
        }) });
        expect(created.returnMessage.message).toBe('Call logged in DriveCentric.');
        const existingCallLog = { thirdPartyLogId: created.logId };

        calls(body => body.callId === created.logId && body.status === 'Hold' && body.duration === 20).reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog, status: { code: 'Hold' }, duration: 20, result: 'Call connected' });

        calls(body => body.callId === created.logId && body.status === 'Disconnected' && body.duration === 20).reply(200, {});
        const updated = await drivecentric.updateCallLog({ user, existingCallLog, status: { code: 'Disconnected' }, duration: 'pending' });
        expect(updated.returnMessage.message).toBe('Call updated in DriveCentric.');
    });

    test('fits rich call notes within the description limit while keeping the full call summary', async () => {
        token();
        const summary = `**${'Discussed <trade-in> & financing 🚙. '.repeat(40)}**\nSummary end`;
        calls(body => body.summary === summary).reply(200, {});
        notes().reply(200, (_url, { description }) => {
            expect(description.length).toBeGreaterThan(950);
            expect(description.length).toBeLessThanOrEqual(1000);
            expect(description).toMatch(/^<b>Call summary<\/b><br\/><b>.*<\/b>…$/u);
            expect(description).toContain('&lt;trade-in&gt; &amp; financing 🚙.');
            expect(description).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#039;)|\p{Surrogate}/u);
            return { noteId: 'short-note' };
        });
        const created = await createCall({ composedLogDetails: summary });
        expect(created.returnMessage.messageType).toBe('success');
    });

    test('truncates a long plain note without adding an unmatched bold tag', async () => {
        token();
        const summary = 'Discussed financing. '.repeat(75);
        calls(body => body.summary === summary).reply(200, {});
        notes().reply(200, (_uri, { description }) => {
            const heading = '<b>Call summary</b><br/>';
            expect(description).toBe(`${heading}${summary.slice(0, 999 - heading.length)}…`);
            expect(description).toHaveLength(1000);
            return {};
        });
        await expect(createCall({ composedLogDetails: summary })).resolves.toMatchObject({ logId: expect.any(String) });
    });

    test('passes the supplied recording URL unchanged on create and update without saving it in the snapshot', async () => {
        token();
        const link = 'https://MEDIA.example:443/audio.mp3?signature=temporary%2Bsignature';
        calls(body => body.recordingUrl === link && body.status === 'RecordingAvailable').reply(200, {});
        const created = await createCall({ callLog: createMockCallLog({ recording: { link } }) });
        const updatedUrl = 'https://MEDIA.example:443/updated.mp3?signature=second%2Bsignature';
        calls(body => body.callId === created.logId && body.recordingUrl === updatedUrl).reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog: { thirdPartyLogId: created.logId }, recordingUrl: updatedUrl });
        const { callLogInfo } = await drivecentric.getCallLog({ user, callLogId: created.logId });
        expect(callLogInfo.fullLogResponse.body).not.toHaveProperty('recordingUrl');
    });

    test('uses only the widget recording link when creating a call', async () => {
        token();
        const link = 'https://ringcentral.github.io/ringcentral-media-reader/?media=https%3A%2F%2Fmedia.ringcentral.com%2Fcontent';
        calls(body => body.recordingUrl === link && body.status === 'RecordingAvailable').reply(200, {});
        await createCall({ recordingUrl: 'https://media.example/other.mp3', callLog: createMockCallLog({ recording: {
            link, downloadUrl: 'https://media.ringcentral.com/content?signature=temporary'
        } }) });
    });

    test.each(['(pending...)', 'http://media.example/audio.mp3', 'https://user:password@media.example/audio.mp3'])(
        'omits unusable widget recording link %s', async link => {
            token();
            calls(body => !('recordingUrl' in body) && !('status' in body)).reply(200, {});
            await createCall({ callLog: createMockCallLog({ recording: {
                link, downloadUrl: 'https://media.ringcentral.com/content?signature=temporary'
            } }) });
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
        const { callLogInfo } = await drivecentric.getCallLog({ user, callLogId: created.logId });
        expect(callLogInfo.note).toBe('Updated note');
        expect(callLogInfo.fullLogResponse.body).not.toHaveProperty('recordingUrl');
        calls(body => body.status === 'Disconnected' && body.recordingUrl === 'https://media.example/next.mp3').reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog: { thirdPartyLogId: created.logId }, status: 'Disconnected',
            recordingDownloadLink: 'https://media.example/next.mp3' });
        calls(body => !('status' in body) && !body.recordingUrl && body.callResult === 'AppointmentSet').reply(200, {});
        await drivecentric.upsertCallDisposition({ user, existingCallLog: { thirdPartyLogId: created.logId }, dispositions: { callResult: 'AppointmentSet' } });
    });

    test('omits disabled call details and defaults a missing duration to zero', async () => {
        token();
        user.userSettings = { addCallLogNote: { value: false }, addCallLogAiNote: { value: false },
            addCallLogTranscript: { value: false }, addCallLogRecording: { value: false }, addCallLogSubject: { value: false } };
        calls(body => body.summary === '' && body.transcript === '' && !body.recordingUrl && body.duration === 0).twice().reply(200, {});
        const created = await createCall({ note: 'Private note', aiNote: 'Do not include', transcript: 'Private transcript',
            callLog: createMockCallLog({ duration: undefined, recording: { link: 'https://media.example/audio.mp3' } }) });
        await drivecentric.updateCallLog({ user, existingCallLog: { thirdPartyLogId: created.logId },
            note: 'Updated private note', recordingLink: 'https://player.example/recording', recordingDownloadLink: 'https://media.example/audio.mp3' });
        expect((await drivecentric.getCallLog({ user, callLogId: created.logId })).callLogInfo).toMatchObject({ note: '', subject: '' });
    });

    test('keeps an intentionally empty composed summary', async () => {
        token();
        calls(body => body.summary === '').reply(200, {});
        await createCall({ composedLogDetails: '', note: 'Raw note', aiNote: 'Raw AI note' });
    });

    test('filters previously enabled details when an existing call is saved with new settings', async () => {
        token();
        user.userSettings = { addCallSessionId: { value: true }, addRingCentralUserName: { value: true },
            addRingCentralNumber: { value: true } };
        const summary = '- Note: Keep this note\n- Session Id: private session\n- RingCentral user name: private name\n'
            + '- RingCentral number and extension: private number\n- Duration: 5 minutes\n\n'
            + '- AI Note:\nPrivate summary\n- Result: part of the AI summary\n--- END\n\n- Transcript:\nKeep this transcript\n--- END\n';
        calls(body => body.summary === summary).reply(200, {});
        notes().reply(200, {});
        const created = await createCall({ note: 'Keep this note', composedLogDetails: summary });
        const existingCallLog = { thirdPartyLogId: created.logId };

        user.userSettings = { addCallSessionId: { value: false }, addCallLogAiNote: { value: false },
            addCallLogDuration: { value: false } };
        const retainedSummary = '- Note: Keep this note\n\n\n- Transcript:\nKeep this transcript\n--- END';
        expect((await drivecentric.getCallLog({ user, callLogId: created.logId })).callLogInfo.fullBody).toBe(retainedSummary);
        calls(body => body.callId === created.logId && body.summary === retainedSummary).reply(200, {});
        notes().reply(200, (_url, body) => {
            expect(body.description).toContain('Keep this transcript');
            expect(body.description).not.toMatch(/private|Duration|Result/i);
            return {};
        });
        await drivecentric.updateCallLog({ user, existingCallLog });
    });

    test('removes the entire disabled call journey from a saved summary with CRLF line breaks', async () => {
        token();
        const summary = '- Summary: Follow-up\r\n- Call journey:\r\nPrivate call leg\r\n--- JOURNEY END\r\n- Duration: 1 minute';
        calls(body => body.summary === summary).reply(200, {});
        notes().reply(200, {});
        const { logId } = await createCall({ composedLogDetails: summary });
        user.userSettings = { addCallLogLegs: { value: false } };
        const { callLogInfo } = await drivecentric.getCallLog({ user, callLogId: logId });
        expect(callLogInfo.fullBody).toBe('- Summary: Follow-up\r\n- Duration: 1 minute');
    });

    test('honors the standard and RingSense transcript settings independently across updates', async () => {
        token();
        user.userSettings = { addCallLogTranscript: { value: false }, addCallLogRingSenseRecordingTranscript: { value: true } };
        calls(body => body.transcript === 'RingSense transcript').twice().reply(200, {});
        const created = await createCall({ transcript: 'Standard transcript', ringSenseTranscript: 'RingSense transcript' });
        const existingCallLog = { thirdPartyLogId: created.logId };
        await drivecentric.updateCallLog({ user, existingCallLog, duration: 15 });

        user.userSettings.addCallLogRingSenseRecordingTranscript.value = false;
        user.userSettings.addCallLogTranscript.value = true;
        calls(body => body.transcript === '').reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog, duration: 25 });
        calls(body => body.transcript === 'Standard transcript').reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog, transcript: 'Standard transcript', ringSenseTranscript: 'RingSense transcript' });
    });

    test('keeps an omitted call transcript and clears an explicitly emptied transcript', async () => {
        token();
        calls(body => body.transcript === 'Original transcript').twice().reply(200, {});
        const { logId } = await createCall({ transcript: 'Original transcript' });
        const existingCallLog = { thirdPartyLogId: logId };
        await drivecentric.updateCallLog({ user, existingCallLog });
        calls(body => body.transcript === '').reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog, transcript: '' });
        expect((await drivecentric.getCallLog({ user, callLogId: logId })).callLogInfo.fullLogResponse.body.transcript).toBe('');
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

    describe('inbound call logging', () => {
        const caller = '+14155551234';
        const callerNumber = '4155551234';
        const crmDealId = '55555555-5555-4555-8555-555555555555';
        const partnerId = '66666666-6666-4666-8666-666666666666';
        const otherCustomerId = '77777777-7777-4777-8777-777777777777';
        const customer = { id: customerId, firstName: 'John', lastName: 'Smith', phones: [{ value: caller }] };
        const summary = '- Note: Asked about a test drive';

        function logInbound(selectedContact?, details = summary, callerName: string | null = caller) {
            return createCall({
                callLog: createMockCallLog({ direction: 'Inbound', from: { phoneNumber: caller, name: callerName },
                    to: { phoneNumber: '+14155550001' }, duration: 120, recording: undefined }),
                contactInfo: selectedContact,
                composedLogDetails: details
            });
        }

        function lookup(customers) {
            return api().get(`${prefix}/customers`).query(query({ offset: '0', phone: callerNumber })).reply(200, { customers });
        }

        function deals() { return api().post(`${prefix}/deal/upsert`).query(query()); }

        function dealResponse(buyerIdentifiers) {
            return { deal: { identifiers: [{ type: 'CrmId', value: crmDealId }], customers: [{ identifiers: buyerIdentifiers }] } };
        }

        test.each([['Inbound', true], ['Outbound', false], [undefined, false]])(
            'enables contact resolution for direction %s only when inbound', (direction, supported) => {
                expect(drivecentric.canResolveCallLogContact({ callLog: { direction } })).toBe(supported);
            });

        test('creates a buyer and lead once, then resumes from confirmed writes after call and note failures', async () => {
            token();
            lookup([]);
            deals().reply(200, (_uri, { deal }) => {
                const [buyer] = deal.customers;
                expect(deal).toMatchObject({ stage: 'Lead', source: { type: 'Phone' } });
                expect(buyer).toMatchObject({ firstName: 'Unknown', lastName: 'Caller', isPrimaryBuyer: true,
                    phones: [{ type: 'Mobile', value: callerNumber }] });
                expect(buyer.identifiers).toEqual([{ type: 'PartnerId', value: expect.any(String) }]);
                return dealResponse([...buyer.identifiers, { type: 'CrmId', value: customerId }]);
            });
            notes().reply(422, { message: 'Description is too long' });
            const rejected = await logInbound({ id: 'createNewContact' });
            expect(rejected.returnMessage).toMatchObject({ messageType: 'warning', message: expect.stringContaining('pinned note description') });
            expect(rejected.logId).toBeUndefined();

            notes().reply(200, (_uri, body) => {
                expect(body).toEqual({ pinned: true, description: '<b>Call summary</b><br/><b>- Note:</b> Asked about a test drive' });
                return { noteId: 'pinned-note' };
            });
            calls().reply(503, {});
            await expect(logInbound()).rejects.toMatchObject({ response: { status: 503 } });

            calls(body => body.crmCustomerId === customerId && body.direction === 'inbound').reply(200, {});
            const saved = await logInbound();
            expect(saved).toMatchObject({ resolvedContactId: customerId, logId: expect.any(String) });
            const snapshot = await drivecentric.getCallLog({ user, callLogId: saved.logId });
            expect(snapshot.callLogInfo.fullLogResponse.inbound).toMatchObject({ crmCustomerId: customerId, crmDealId, noteId: 'pinned-note' });

            const startTime = '2024-01-15T10:01:00.000Z';
            calls(body => body.callId === saved.logId && body.duration === 120 && body.startTime === startTime).reply(200, {});
            await drivecentric.updateCallLog({ user, existingCallLog: { thirdPartyLogId: saved.logId }, startTime, duration: 'pending' });

            const changedCustomer = await logInbound({ id: otherCustomerId });
            expect(changedCustomer.returnMessage.message).toContain('already linked to a different DriveCentric customer');
        });

        test.each([
            ['multiple phone matches without a selection', [{ ...customer }, { ...customer, id: otherCustomerId }], undefined, 'Multiple DriveCentric customers'],
            ['a selected customer with no name to search', [], { id: customerId }, 'did not match the inbound number'],
            ['a matched customer missing a last name', [{ ...customer, lastName: '' }], undefined, 'Complete the existing buyer'],
        ])('stops before writing for %s', async (_label, customers, selection, warning) => {
            token();
            lookup(customers);
            const result = await logInbound(selection);
            expect(result.logId).toBeUndefined();
            expect(result.returnMessage).toMatchObject({ messageType: 'warning', message: expect.stringContaining(warning) });
        });

        test.each([[null, 'Unknown', 'Caller'], ['Pat van Smith', 'Pat', 'van Smith']])(
            'uses the expected buyer name for an unmatched caller named %s', async (callerName, firstName, lastName) => {
                token();
                lookup([]);
                deals().reply(200, (_uri, { deal }) => {
                    expect(deal.customers[0]).toMatchObject({ firstName, lastName });
                    return dealResponse([{ type: 'CrmId', value: customerId }]);
                });
                calls(body => body.crmCustomerId === customerId).reply(200, {});
                await expect(logInbound(undefined, '', callerName)).resolves.toMatchObject({ resolvedContactId: customerId });
            });

        test('verifies a selected buyer by name and phone and sends existing CRM and partner IDs', async () => {
            token();
            lookup([]);
            api().get(`${prefix}/customers`).query(query({ offset: '0', firstName: 'John', lastName: 'Smith' }))
                .reply(200, { customers: [{ ...customer, customerType: 'Company', companyName: 'Example Motors', middleName: 'Lee',
                    identifiers: [{ type: 'PartnerId', value: null }, { type: 'PartnerId', value: partnerId }] }] });
            deals().reply(200, (_uri, { deal }) => {
                expect(deal.customers).toEqual([{
                    identifiers: [{ type: 'PartnerId', value: partnerId }, { type: 'CrmId', value: customerId }],
                    type: 'Company', isPrimaryBuyer: true, companyName: 'Example Motors', firstName: 'John', middleName: 'Lee', lastName: 'Smith'
                }]);
                return dealResponse([{ type: 'CrmId', value: customerId }]);
            });
            calls(body => body.crmCustomerId === customerId && body.summary === '').reply(200, {});
            await expect(logInbound(contactInfo, '')).resolves.toMatchObject({ resolvedContactId: customerId });
        });

        test('uses the just-created customer while DriveCentric search catches up', async () => {
            token();
            api().post(`${prefix}/customers`).query(query()).reply(201, { customer });
            const { contactInfo: created } = await drivecentric.createContact({ user, phoneNumber: caller, newContactName: 'John Smith' });
            lookup([]);
            deals().reply(200, (_uri, { deal }) => {
                expect(deal.customers[0]).toMatchObject({ firstName: 'John', lastName: 'Smith',
                    identifiers: expect.arrayContaining([{ type: 'CrmId', value: created.id }]) });
                return dealResponse([{ type: 'CrmId', value: created.id }]);
            });
            calls(body => body.crmCustomerId === created.id).reply(200, {});
            await expect(logInbound(created, '')).resolves.toMatchObject({ resolvedContactId: created.id });
        });

        test('honors the customer saved by another worker between the deal lookup and write claim', async () => {
            token();
            lookup([customer]);
            deals().reply(200, dealResponse([{ type: 'CrmId', value: customerId }]));
            calls().reply(200, {});
            await expect(logInbound(contactInfo, '')).resolves.toMatchObject({ resolvedContactId: customerId });

            jest.spyOn(CacheModel, 'findByPk').mockResolvedValueOnce(null);
            lookup([{ ...customer, id: otherCustomerId }]);
            const result = await logInbound({ id: otherCustomerId }, '');
            expect(result.logId).toBeUndefined();
            expect(result.returnMessage.message).toContain('already linked to a different DriveCentric customer');
        });

        test.each([
            ['a different buyer', [{ type: 'CrmId', value: otherCustomerId }], 'returned a different customer CRM ID'],
            ['ambiguous CRM identifiers', [{ type: 'CrmId', value: customerId }, { type: 'CrmId', value: otherCustomerId }], 'ambiguous CrmId'],
            ['no buyer list', undefined, 'Returned CRM customer ID must be a non-empty GUID'],
        ])('leaves a deal pending when the response contains %s', async (_label, identifiers, error) => {
            token();
            lookup([customer]);
            deals().reply(200, identifiers ? dealResponse(identifiers) : { deal: { identifiers: [{ type: 'CrmId', value: crmDealId }] } });
            await expect(logInbound(contactInfo)).rejects.toThrow(error);
            const record = await CacheModel.findOne({ where: { userId: user.id, cacheKey: 'drivecentric-inbound-deal' } });
            expect(record.status).toBe('pending');
        });

        test('leaves a note pending when the successful response omits its ID', async () => {
            token();
            lookup([customer]);
            deals().reply(200, dealResponse([{ type: 'CrmId', value: customerId }]));
            notes().reply(200, { noteId: ' ' });
            await expect(logInbound()).rejects.toThrow('did not return a pinned note ID');
            const record = await CacheModel.findOne({ where: { userId: user.id, cacheKey: 'drivecentric-inbound-note' } });
            expect(record.status).toBe('pending');
        });

        test('propagates pinned note validation errors without a description error message', async () => {
            token();
            lookup([customer]);
            deals().reply(200, dealResponse([{ type: 'CrmId', value: customerId }]));
            notes().reply(422, {});
            await expect(logInbound()).rejects.toMatchObject({ response: { status: 422 } });
            expect(await CacheModel.findOne({ where: { userId: user.id, cacheKey: 'drivecentric-inbound-note' } })).toBeNull();
        });
    });

    test('rejects invalid direction, duration and missing stable call identities', async () => {
        await expect(createCall({ callLog: createMockCallLog({ direction: 'invalid' }) })).rejects.toThrow('direction');
        await expect(createCall({ callLog: createMockCallLog({ direction: undefined }) })).rejects.toThrow('direction');
        await expect(createCall({ callLog: createMockCallLog({ duration: -1 }) })).rejects.toThrow('non-negative');
        await expect(createCall({ callLog: {} })).rejects.toThrow('stable RingCentral');
    });

    test.each([['source and destination', undefined], ['destination', { phoneNumber: '+14155550001' }]])(
        'warns when the %s phone number is missing', async (missing, from) => {
            const callLog = createMockCallLog({ from, to: undefined });
            const result = await createCall({ callLog });
            expect(result.returnMessage).toMatchObject({ messageType: 'warning', message: expect.stringContaining(`the ${missing} in the RingCentral call record`) });
            expect(result.logId).toBeUndefined();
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

    test('recovers the destination from the call leg matching the direction and source', async () => {
        const from = { phoneNumber: '+14155550001' };
        const matchingLeg = { direction: 'Outbound', from, to: { phoneNumber: '+14155551234' } };
        const legs = [
            null,
            { ...matchingLeg, direction: 'Inbound' },
            { ...matchingLeg, from: { phoneNumber: '+14155550002' } },
            { ...matchingLeg, to: {} },
            matchingLeg
        ];
        token();
        calls(body => body.sourcePhoneNumber === '4155550001' && body.destinationPhoneNumber === '4155551234').reply(200, {});
        const result = await createCall({ callLog: createMockCallLog({ from, to: undefined, direction: 'Outbound', legs, recording: undefined }) });
        expect(result.logId).toEqual(expect.any(String));
    });

    test('rejects an update when the saved phone numbers are invalid', async () => {
        token();
        calls().reply(200, {});
        const { logId } = await createCall();
        const saved = await CacheModel.findOne({ where: { userId: user.id, cacheKey: 'drivecentric-call' } });
        await saved.update({ data: { ...saved.data, body: { ...saved.data.body, destinationPhoneNumber: '101' } } });
        await expect(drivecentric.updateCallLog({ user, existingCallLog: { thirdPartyLogId: logId } })).rejects.toThrow('valid 10-digit phone numbers');
    });

    test('resolves assigned CRM users from admin mappings', async () => {
        jest.spyOn(AdminConfigModel, 'findByPk').mockResolvedValue({ userMappings: [{ rcExtensionId: ['101', '102'], crmUserId: otherUserId }] });
        token();
        calls(body => body.crmUserId === otherUserId).reply(200, {});
        await createCall({ hashedAccountId: 'hashed-account', additionalSubmission: { isAssignedToUser: true, adminAssignedUserRcId: '102' } });
    });

    test('updates ownership and handles an older call snapshot without a summary', async () => {
        token();
        calls(body => body.crmUserId === crmUserId).reply(200, {});
        const { logId } = await createCall();
        const saved = await CacheModel.findOne({ where: { userId: user.id, cacheKey: 'drivecentric-call' } });
        const { summary, ...bodyWithoutSummary } = saved.data.body;
        await saved.update({ data: { ...saved.data, body: bodyWithoutSummary } });
        expect((await drivecentric.getCallLog({ user, callLogId: logId })).callLogInfo.fullBody).toBe('');
        jest.spyOn(AdminConfigModel, 'findByPk').mockResolvedValue({ userMappings: [{ rcExtensionId: '102', crmUserId: otherUserId }] });
        const existingCallLog = { thirdPartyLogId: logId };
        calls(body => body.crmUserId === otherUserId && body.summary === '').reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog, hashedAccountId: 'hashed-account', subject: 'Follow-up',
            additionalSubmission: { isAssignedToUser: true, adminAssignedUserRcId: '102' } });
        expect((await drivecentric.getCallLog({ user, callLogId: logId })).callLogInfo.subject).toBe('Follow-up');

        user.userSettings = { addCallLogSubject: { value: false } };
        calls(body => body.summary.includes('- Note: Updated note')).reply(200, {});
        notes().reply(200, {});
        await drivecentric.updateCallLog({ user, existingCallLog, note: 'Updated note' });
        expect((await drivecentric.getCallLog({ user, callLogId: logId })).callLogInfo.subject).toBe('');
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
            && body.body === '' && body.mediaUrls[0] === 'https://media.example/image.png?signature=temporary').query(query()).reply(200, {});
        expect((await drivecentric.updateMessageLog(sms({ message: createMockMessage({ id: 'message-2', type: 'MMS', subject: undefined,
            attachments: [{ type: 'MmsAttachment', contentType: 'image/png' }] }),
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
            { id: 'selected-app-oldest', direction: 'Outbound', creationTime: '2026-12-07T10:00:00Z', subject: 'Selected first message <b>literal</b> & reply' }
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
            expect(body.description).toContain('<b>Conversation summary</b><br/>');
            expect(body.description).toContain('<b>Participants</b><br/>');
            expect(body.description).toContain('<b>Conversation (2 messages)</b><br/>');
            expect(body.description).toMatch(/Selected first message &lt;b&gt;literal&lt;\/b&gt; &amp; reply[\s\S]*Selected reply/);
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

    test('requires a note ID when saving selected messages with the default title', async () => {
        token();
        notes().reply(200, (_uri, body) => {
            expect(body).toEqual({ pinned: false, description: '<b>Selected messages</b><br/><br/>History' });
            return {};
        });
        const message = createMockMessage();
        await expect(drivecentric.createMessageLog({ user, contactInfo, messages: [message], sharedSMSLogContent: { body: 'History' } }))
            .rejects.toThrow('did not return a selected message note ID');
    });

    test('propagates a write-claim database failure before sending an SMS', async () => {
        token();
        jest.spyOn(CacheModel, 'create').mockRejectedValueOnce(new Error('Local database unavailable'));
        await expect(drivecentric.createMessageLog(sms())).rejects.toThrow('Local database unavailable');
    });

    test.each([
        [{ to: [{}, {}] }, 'one-to-one SMS/MMS'],
        [{ id: '' }, 'stable RingCentral message'],
    ])('rejects invalid selected messages (%j)', async (messageOverrides, error) => {
        const message = createMockMessage(messageOverrides);
        await expect(drivecentric.createMessageLog({ user, contactInfo, messages: [message], sharedSMSLogContent: { body: 'History' } }))
            .rejects.toThrow(error);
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

    test('defaults omitted agent-line totals and failures to empty results', async () => {
        token();
        const entries = [{ userId: crmUserId, agentLine: '4155551234' }];
        api().post(`${prefix}/telephony/agent-lines`, { entries }).query(query()).reply(200, {});
        await expect(drivecentric.setAgentLines({ user, entries })).resolves.toEqual({ successful: true, successCount: 0, failures: [] });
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
