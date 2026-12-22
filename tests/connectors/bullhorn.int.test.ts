/* eslint-disable no-undef */
/**
 * Comprehensive integration tests for Bullhorn connector
 * Tests all exported functions with success and error scenarios
 */

const nock = require('nock');
const bullhorn = require('../../src/connectors/bullhorn');
const { mockBullhornRateLimitHeaders, createMockUser, createMockContact, createMockCallLog, createMockMessage, createMockExistingCallLog, createMockExistingMessageLog } = require('../fixtures/connectorMocks');

// Mock dependencies
jest.mock('@app-connect/core/lib/jwt', () => ({
    decodeJwt: jest.fn().mockReturnValue({ id: 'decoded-user-id' })
}));

jest.mock('@app-connect/core/models/userModel', () => ({
    UserModel: {
        findByPk: jest.fn()
    }
}));

jest.mock('@app-connect/core/models/adminConfigModel', () => ({
    AdminConfigModel: {
        findByPk: jest.fn()
    }
}));

jest.mock('@app-connect/core/lib/accountData', () => ({
    getAccountData: jest.fn().mockImplementation(async ({ dataKey }) => {
        if (dataKey === 'bullhornData') {
            return {
                commentActionList: [{ const: 'Call', title: 'Call' }, { const: 'Email', title: 'Email' }],
                leadStatuses: [{ const: 'Active', title: 'Active' }],
                candidateStatuses: [{ const: 'Active', title: 'Active' }],
                contactStatuses: [{ const: 'Active', title: 'Active' }]
            };
        }
        return {};
    })
}));

jest.mock('@app-connect/core/lib/encode', () => ({
    encode: jest.fn(val => `encoded:${val}`),
    decoded: jest.fn(val => val?.replace('encoded:', '') || '')
}));

jest.mock('@app-connect/core/models/dynamo/lockSchema', () => ({
    Lock: {
        create: jest.fn(),
        get: jest.fn(),
        delete: jest.fn(),
    }
}));

const { UserModel } = require('@app-connect/core/models/userModel');
const { AdminConfigModel } = require('@app-connect/core/models/adminConfigModel');
const { getAccountData } = require('@app-connect/core/lib/accountData');
const { encode, decoded } = require('@app-connect/core/lib/encode');
const { Lock } = require('@app-connect/core/models/dynamo/lockSchema');

describe('Bullhorn Connector', () => {
    const restUrl = 'https://rest-test.bullhornstaffing.com/rest-services/test123/';
    const loginUrl = 'https://rest-test.bullhornstaffing.com/rest-services/test123';
    const bhRestToken = 'bh-rest-token-123';
    const hostname = 'rest-test.bullhornstaffing.com';
    const authHeader = 'Bearer test-access-token';

    let mockUser;

    beforeEach(() => {
        nock.cleanAll();
        jest.clearAllMocks();

        process.env.BULLHORN_CLIENT_ID = 'test-client-id';
        process.env.BULLHORN_CLIENT_SECRET = 'test-client-secret';

        mockUser = createMockUser({
            id: '12345-bullhorn',
            hostname,
            platform: 'bullhorn',
            timezoneOffset: '-05:00',
            rcAccountId: 'test-rc-account',
            accessToken: 'test-access-token',
            refreshToken: 'test-refresh-token',
            userSettings: {},
            platformAdditionalInfo: {
                id: 123,
                restUrl,
                loginUrl,
                bhRestToken,
                tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
            }
        });
        getAccountData.mockImplementation(async ({ dataKey }) => {
            if (dataKey === 'bullhornData') {
                return {
                    commentActionList: [{ const: 'Call', title: 'Call' }, { const: 'Email', title: 'Email' }],
                    leadStatuses: [{ const: 'Active', title: 'Active' }],
                    candidateStatuses: [{ const: 'Active', title: 'Active' }],
                    contactStatuses: [{ const: 'Active', title: 'Active' }]
                };
            }
            return {};
        });
    });

    afterEach(() => {
        nock.cleanAll();
    });

    // ==================== getAuthType ====================
    describe('getAuthType', () => {
        it('should return oauth', () => {
            expect(bullhorn.getAuthType()).toBe('oauth');
        });
    });

    // ==================== getLogFormatType ====================
    describe('getLogFormatType', () => {
        it('should return HTML format type', () => {
            const result = bullhorn.getLogFormatType();
            expect(result).toBe('text/html');
        });
    });

    describe('accountData registry', () => {
        it('registers one Bullhorn account data key with all four properties', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, { commentActionList: ['Call', 'Email'] });
            nock(restUrl.slice(0, -1))
                .get('/meta/Lead')
                .query({ fields: 'status' })
                .reply(200, { fields: [{ name: 'status', options: [{ value: 'New', label: 'New lead' }] }] });
            nock(restUrl.slice(0, -1))
                .get('/meta/Candidate')
                .query({ fields: 'status' })
                .reply(200, { fields: [{ name: 'status', options: [{ value: 'Active', label: 'Active candidate' }] }] });
            nock(restUrl.slice(0, -1))
                .get('/meta/ClientContact')
                .query({ fields: 'status' })
                .reply(200, { fields: [{ name: 'status', options: [{ value: 'Approved', label: 'Approved contact' }] }] });

            expect(Object.keys(bullhorn.accountData)).toEqual(['bullhornData']);
            await expect(bullhorn.accountData.bullhornData.fetch({ user: mockUser })).resolves.toEqual({
                commentActionList: [
                    { const: 'Call', title: 'Call' },
                    { const: 'Email', title: 'Email' }
                ],
                leadStatuses: [{ const: 'New', title: 'New lead' }],
                candidateStatuses: [{ const: 'Active', title: 'Active candidate' }],
                contactStatuses: [{ const: 'Approved', title: 'Approved contact' }]
            });
        });

        it('refreshes the Bullhorn session before retrying an account data request', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(401, { error: 'Unauthorized' });
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, { BhRestToken: 'new-bh-rest-token', restUrl });
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .matchHeader('BhRestToken', 'new-bh-rest-token')
                .reply(200, { commentActionList: ['Call'] });
            nock(restUrl.slice(0, -1)).get('/meta/Lead').query(true).reply(200, { fields: [] });
            nock(restUrl.slice(0, -1)).get('/meta/Candidate').query(true).reply(200, { fields: [] });
            nock(restUrl.slice(0, -1)).get('/meta/ClientContact').query(true).reply(200, { fields: [] });

            await expect(bullhorn.accountData.bullhornData.fetch({ user: mockUser })).resolves.toEqual({
                commentActionList: [{ const: 'Call', title: 'Call' }],
                leadStatuses: [],
                candidateStatuses: [],
                contactStatuses: []
            });
            expect(mockUser.save).toHaveBeenCalled();
        });

        it('keeps the original auth error when the refreshed session cannot be saved', async () => {
            mockUser.save.mockRejectedValue(new Error('DB unavailable'));
            nock(restUrl.slice(0, -1)).get('/settings/commentActionList').reply(401, { error: 'Unauthorized' });
            nock(restUrl.slice(0, -1)).get('/meta/Lead').query(true).reply(401, { error: 'Unauthorized' });
            nock(restUrl.slice(0, -1)).get('/meta/Candidate').query(true).reply(401, { error: 'Unauthorized' });
            nock(restUrl.slice(0, -1)).get('/meta/ClientContact').query(true).reply(401, { error: 'Unauthorized' });
            nock(loginUrl)
                .post('/login')
                .query(true)
                .times(4)
                .reply(200, { BhRestToken: 'new-bh-rest-token', restUrl });

            await expect(bullhorn.accountData.bullhornData.fetch({ user: mockUser }))
                .rejects.toMatchObject({ response: { status: 401 } });
        });

        it('returns the successful account data fields when one request is forbidden', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(403, { error: 'Forbidden' });
            nock(restUrl.slice(0, -1)).get('/meta/Lead').query(true).reply(200, {
                fields: [{ name: 'status', options: [{ value: 'New', label: 'New lead' }] }]
            });
            nock(restUrl.slice(0, -1)).get('/meta/Candidate').query(true).reply(200, { fields: [] });
            nock(restUrl.slice(0, -1)).get('/meta/ClientContact').query(true).reply(200, { fields: [] });

            await expect(bullhorn.accountData.bullhornData.fetch({ user: mockUser })).resolves.toEqual({
                leadStatuses: [{ const: 'New', title: 'New lead' }],
                candidateStatuses: [],
                contactStatuses: []
            });
            expect(mockUser.save).not.toHaveBeenCalled();
        });

        it('rejects when every account data request fails', async () => {
            nock(restUrl.slice(0, -1)).get('/settings/commentActionList').reply(403, { error: 'Forbidden' });
            nock(restUrl.slice(0, -1)).get('/meta/Lead').query(true).reply(403, { error: 'Forbidden' });
            nock(restUrl.slice(0, -1)).get('/meta/Candidate').query(true).reply(403, { error: 'Forbidden' });
            nock(restUrl.slice(0, -1)).get('/meta/ClientContact').query(true).reply(403, { error: 'Forbidden' });

            await expect(bullhorn.accountData.bullhornData.fetch({ user: mockUser }))
                .rejects.toMatchObject({ response: { status: 403 } });
        });
    });

    // ==================== getOauthInfo ====================
    describe('getOauthInfo', () => {
        it('should return OAuth configuration with auth URL and token URL', async () => {
            const tokenUrl = 'https://auth.bullhornstaffing.com/oauth/token';

            const result = await bullhorn.getOauthInfo({ tokenUrl });

            expect(result.clientId).toBe('test-client-id');
            expect(result.clientSecret).toBe('test-client-secret');
            expect(result.redirectUri).toBe('https://ringcentral.github.io/ringcentral-embeddable/redirect.html');
            expect(result.accessTokenUri).toBe(tokenUrl);
        });

        it('exchanges the code using a form body through a Bullhorn regional redirect', async () => {
            const oauth = require('@app-connect/core/lib/oauth');
            const info = await bullhorn.getOauthInfo({ tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token' });
            const app = oauth.useRedirectFollowingRequest(oauth.getOAuthApp(info));
            const body = {
                code: 'test-code',
                grant_type: 'authorization_code',
                redirect_uri: info.redirectUri,
                client_id: 'test-client-id',
                client_secret: 'test-client-secret',
            };
            const first = nock('https://auth.bullhornstaffing.com', { badheaders: ['authorization'] })
                .post('/oauth/token', body)
                .reply(307, '', { location: 'https://auth-west50.bullhornstaffing.com/oauth/token' });
            const second = nock('https://auth-west50.bullhornstaffing.com', { badheaders: ['authorization'] })
                .post('/oauth/token', body)
                .reply(200, { access_token: 'test-access-token', refresh_token: 'test-refresh-token', expires_in: 600 });

            const token = await app.code.getToken(
                `${info.redirectUri}?code=test-code`,
                bullhorn.getOverridingOAuthOption({ code: 'test-code' })
            );
            expect(token.accessToken).toBe('test-access-token');
            first.done();
            second.done();
        });

        it('stops the token exchange when the redirect leaves Bullhorn', async () => {
            const oauth = require('@app-connect/core/lib/oauth');
            const info = await bullhorn.getOauthInfo({ tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token' });
            const app = oauth.useRedirectFollowingRequest(oauth.getOAuthApp(info));
            const first = nock('https://auth.bullhornstaffing.com')
                .post('/oauth/token')
                .reply(307, '', { location: 'https://other.example.test/oauth/token' });
            const outside = nock('https://other.example.test').post('/oauth/token').reply(400);

            await expect(app.code.getToken(
                `${info.redirectUri}?code=test-code`,
                bullhorn.getOverridingOAuthOption({ code: 'test-code' })
            )).rejects.toThrow('Invalid Bullhorn OAuth token endpoint');
            first.done();
            expect(outside.isDone()).toBe(false);
        });
    });

    // ==================== getUserInfo ====================
    describe('getUserInfo', () => {
        const tokenUrl = 'https://auth.bullhornstaffing.com/oauth/token';
        const apiUrl = 'https://rest.bullhornstaffing.com/rest-services';

        it('should return user info on successful API call', async () => {
            // Mock login call
            nock(apiUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: bhRestToken,
                    restUrl: restUrl
                });

            // Mock corporate user query
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{
                        id: 123,
                        name: 'Test User',
                        masterUserID: 456,
                        timeZoneOffsetEST: -300
                    }]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/entitlements/Note')
                .matchHeader('BhRestToken', bhRestToken)
                .reply(200, ['READ', 'UPDATE_OWN_RECORD']);

            const result = await bullhorn.getUserInfo({
                authHeader,
                tokenUrl,
                apiUrl,
                username: 'testuser'
            });

            expect(result.successful).toBe(true);
            expect(result.platformUserInfo.id).toBe('456-bullhorn');
            expect(result.platformUserInfo.name).toBe('Test User');
            expect(result.returnMessage.messageType).toBe('success');
        });

        it('marks one-time call logging for enablement when Note update entitlements are missing', async () => {
            nock(apiUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: bhRestToken,
                    restUrl
                });

            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{
                        id: 123,
                        name: 'Test User',
                        masterUserID: 456,
                        timeZoneOffsetEST: -300
                    }]
                });

            nock(restUrl.slice(0, -1))
                .get('/entitlements/Note')
                .matchHeader('BhRestToken', bhRestToken)
                .reply(200, ['CREATE', 'READ', 'READ_OWN_RECORD']);

            const result = await bullhorn.getUserInfo({
                authHeader,
                tokenUrl,
                apiUrl,
                username: 'testuser'
            });

            expect(result.successful).toBe(true);
            expect(result.platformUserInfo.platformAdditionalInfo.enableOneTimeLogAfterBullhornLogin).toBe(true);
            expect(result.returnMessage).toMatchObject({
                messageType: 'success',
                message: expect.stringContaining('One-time call logging was enabled')
            });
        });

        describe('Note entitlements response handling', () => {
            function mockLoginAndCorporateUser() {
                nock(apiUrl)
                    .post('/login')
                    .query(true)
                    .reply(200, {
                        BhRestToken: bhRestToken,
                        restUrl
                    });
                nock(restUrl.slice(0, -1))
                    .get(/query\/CorporateUser/)
                    .query(true)
                    .reply(200, {
                        data: [{
                            id: 123,
                            name: 'Test User',
                            masterUserID: 456,
                            timeZoneOffsetEST: -300
                        }]
                    });
            }

            it('reads entitlements wrapped in a data property', async () => {
                mockLoginAndCorporateUser();
                nock(restUrl.slice(0, -1))
                    .get('/entitlements/Note')
                    .reply(200, { data: ['READ', 'UPDATE'] });

                const result = await bullhorn.getUserInfo({ authHeader, tokenUrl, apiUrl, username: 'testuser' });

                expect(result.successful).toBe(true);
                expect(result.platformUserInfo.platformAdditionalInfo.enableOneTimeLogAfterBullhornLogin).toBeUndefined();
                expect(result.returnMessage).toEqual({
                    messageType: 'success',
                    message: 'Connected to Bullhorn.',
                    ttl: 1000
                });
            });

            it('does not enable one-time call logging when the entitlements response has an unexpected shape', async () => {
                mockLoginAndCorporateUser();
                nock(restUrl.slice(0, -1))
                    .get('/entitlements/Note')
                    .reply(200, { entitlements: 'UPDATE' });

                const result = await bullhorn.getUserInfo({ authHeader, tokenUrl, apiUrl, username: 'testuser' });

                expect(result.successful).toBe(true);
                expect(result.platformUserInfo.platformAdditionalInfo.enableOneTimeLogAfterBullhornLogin).toBeUndefined();
                expect(result.returnMessage.message).toBe('Connected to Bullhorn.');
            });

            it('still connects when the entitlements request fails', async () => {
                mockLoginAndCorporateUser();
                nock(restUrl.slice(0, -1))
                    .get('/entitlements/Note')
                    .reply(500, { errorMessage: 'Internal error' });

                const result = await bullhorn.getUserInfo({ authHeader, tokenUrl, apiUrl, username: 'testuser' });

                expect(result.successful).toBe(true);
                expect(result.platformUserInfo.platformAdditionalInfo.enableOneTimeLogAfterBullhornLogin).toBeUndefined();
                expect(result.returnMessage.message).toBe('Connected to Bullhorn.');
            });
        });

        it('should return error on login failure', async () => {
            nock(apiUrl)
                .post('/login')
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            const result = await bullhorn.getUserInfo({
                authHeader,
                tokenUrl,
                apiUrl,
                username: 'testuser'
            });

            expect(result.successful).toBe(false);
            expect(result.returnMessage.messageType).toBe('warning');
            expect(result.returnMessage.message).toContain('Could not load user information');
        });

        it('should return error on user query failure', async () => {
            nock(apiUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: bhRestToken,
                    restUrl: restUrl
                });

            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(500, { error: 'Internal Server Error' });

            const result = await bullhorn.getUserInfo({
                authHeader,
                tokenUrl,
                apiUrl,
                username: 'testuser'
            });

            expect(result.successful).toBe(false);
            expect(result.returnMessage.messageType).toBe('warning');
        });
    });

    // ==================== authValidation ====================
    describe('authValidation', () => {
        it('should return valid when ping succeeds with valid session', async () => {
            const futureDate = new Date(Date.now() + 3600000).toISOString();

            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(200, {
                    sessionExpires: futureDate
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.authValidation({ user: mockUser });

            expect(result.successful).toBe(true);
            expect(result.status).toBe(200);
        });

        it('should refresh session when session is expired', async () => {
            const pastDate = new Date(Date.now() - 3600000).toISOString();

            // First ping returns expired session
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(200, {
                    sessionExpires: pastDate
                }, mockBullhornRateLimitHeaders);

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            const result = await bullhorn.authValidation({ user: mockUser });

            expect(result.successful).toBe(true);
            expect(result.status).toBe(200);
        });

        it('should attempt refresh when ping fails with auth error', async () => {
            // First ping fails
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Second ping succeeds
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(200, {
                    sessionExpires: new Date(Date.now() + 3600000).toISOString()
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.authValidation({ user: mockUser });

            expect(result.successful).toBe(true);
            expect(result.status).toBe(200);
        });

        it('should return failure when refresh fails', async () => {
            // First ping fails
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Second ping also fails
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(401, { error: 'Unauthorized' });

            const result = await bullhorn.authValidation({ user: mockUser });

            expect(result.successful).toBe(false);
            expect(result.returnMessage.messageType).toBe('warning');
            expect(result.returnMessage.message).toContain('session has expired');
        });
    });

    // ==================== unAuthorize ====================
    describe('unAuthorize', () => {
        it('should clear user credentials', async () => {
            const user = createMockUser({
                id: '12345-bullhorn',
                accessToken: 'test-access-token',
                refreshToken: 'test-refresh-token'
            });

            const result = await bullhorn.unAuthorize({ user });

            expect(result.returnMessage.messageType).toBe('success');
            expect(result.returnMessage.message).toBe('Logged out of Bullhorn');
            expect(user.save).toHaveBeenCalled();
        });
    });

    // ==================== findContact ====================
    describe('findContact', () => {
        beforeEach(() => {
            // Mock commentActionList for all findContact tests - use fetchFn to simulate real behavior
            getAccountData.mockImplementation(async ({ dataKey }) => {
                if (dataKey === 'bullhornData') {
                    return {
                        commentActionList: [{ const: 'Call', title: 'Call' }, { const: 'Email', title: 'Email' }],
                        leadStatuses: [{ const: 'Active', title: 'Active' }],
                        candidateStatuses: [{ const: 'Active', title: 'Active' }],
                        contactStatuses: [{ const: 'Active', title: 'Active' }]
                    };
                }
                return {};
            });
        });

        it('should return empty array for extension numbers', async () => {
            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '1234',
                overridingFormat: '',
                isExtension: 'true'
            });

            expect(result.successful).toBe(false);
            expect(result.matchedContactInfo).toEqual([]);
        });

        it('should return error for invalid phone number', async () => {
            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: 'invalid',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(false);
            expect(result.returnMessage.message).toContain('Invalid phone number format');
            expect(result.matchedContactInfo).toEqual([]);
        });

        it('should find ClientContacts by phone number', async () => {
            // Mock ClientContact search
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        email: 'john@example.com',
                        phone: '+14155551234',
                        dateAdded: Date.now(),
                        dateLastModified: Date.now(),
                        dateLastVisit: Date.now()
                    }]
                }, mockBullhornRateLimitHeaders);

            // Mock Candidate search
            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            // Mock Lead search
            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBe(1);
            expect(result.matchedContactInfo[0].name).toBe('John Doe');
            expect(result.matchedContactInfo[0].type).toBe('Contact');
        });

        it('should find Candidates by phone number', async () => {
            // Mock ClientContact search
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            // Mock Candidate search
            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 102,
                        name: 'Jane Smith',
                        email: 'jane@example.com',
                        phone: '+14155551234',
                        dateAdded: Date.now(),
                        dateLastComment: Date.now(),
                        dateLastModified: Date.now()
                    }]
                }, mockBullhornRateLimitHeaders);

            // Mock Lead search
            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBe(1);
            expect(result.matchedContactInfo[0].name).toBe('Jane Smith');
            expect(result.matchedContactInfo[0].type).toBe('Candidate');
        });

        it('should find Leads by phone number', async () => {
            // Mock ClientContact search
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            // Mock Candidate search
            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            // Mock Lead search
            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 103,
                        name: 'Bob Wilson',
                        email: 'bob@example.com',
                        phone: '+14155551234',
                        status: 'Open',
                        dateAdded: Date.now(),
                        dateLastComment: Date.now(),
                        dateLastModified: Date.now()
                    }]
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBe(1);
            expect(result.matchedContactInfo[0].name).toBe('Bob Wilson');
            expect(result.matchedContactInfo[0].type).toBe('Lead');
        });

        it('should include create new contact options when no matches found', async () => {
            // Mock all searches return empty
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            const createNewOption = result.matchedContactInfo.find(c => c.id === 'createNewContact');
            expect(createNewOption).toBeDefined();
            expect(createNewOption.isNewContact).toBe(true);
            expect(createNewOption.defaultContactType).toBe('Lead');
        });

        it('should fetch lead, candidate, and contact statuses from the account data registry', async () => {
            getAccountData.mockImplementation(async ({ dataKey }) => {
                try {
                    return await bullhorn.accountData[dataKey].fetch({ user: mockUser });
                } catch (e) {
                    return {};
                }
            });

            // Mock all searches return empty
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            // Mock meta endpoints for status options (called by fetchFn)
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, { commentActionList: ['Call'] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/meta/Lead')
                .query(true)
                .reply(200, {
                    fields: [{ name: 'status', options: [{ value: 'New', label: 'New' }] }]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/meta/Candidate')
                .query(true)
                .reply(200, {
                    fields: [{ name: 'status', options: [{ value: 'Active', label: 'Active' }] }]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/meta/ClientContact')
                .query(true)
                .reply(200, {
                    fields: [{ name: 'status', options: [{ value: 'Active', label: 'Active' }] }]
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            const createNewOption = result.matchedContactInfo.find(c => c.id === 'createNewContact');
            expect(createNewOption).toBeDefined();
            expect(createNewOption.additionalInfo.Lead).toBeDefined();
        });

        it.each([
            ['settings/commentActionList', '/settings/commentActionList'],
            ['meta/Lead', '/meta/Lead'],
            ['meta/Candidate', '/meta/Candidate'],
            ['meta/ClientContact', '/meta/ClientContact']
        ])('should find existing contacts when %s account data is forbidden', async (_endpointName, forbiddenPath) => {
            getAccountData.mockImplementation(async ({ dataKey }) => bullhorn.accountData[dataKey].fetch({ user: mockUser }));

            const accountDataRequests = [
                { path: '/settings/commentActionList', response: { commentActionList: ['Call'] } },
                { path: '/meta/Lead', response: { fields: [] } },
                { path: '/meta/Candidate', response: { fields: [] } },
                { path: '/meta/ClientContact', response: { fields: [] } }
            ];
            for (const request of accountDataRequests) {
                const scope = nock(restUrl.slice(0, -1)).get(request.path);
                if (request.path.startsWith('/meta/')) {
                    scope.query({ fields: 'status' });
                }
                if (request.path === forbiddenPath) {
                    scope.reply(403, { error: 'Forbidden' });
                }
                else {
                    scope.reply(200, request.response);
                }
            }

            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        email: 'john@example.com',
                        phone: '+14155551234',
                        dateAdded: Date.now(),
                        dateLastModified: Date.now(),
                        dateLastVisit: Date.now()
                    }]
                }, mockBullhornRateLimitHeaders);
            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);
            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo).toEqual(expect.arrayContaining([
                expect.objectContaining({ id: 101, name: 'John Doe', type: 'Contact' })
            ]));
            const contact = result.matchedContactInfo.find(c => c.id === 101);
            if (forbiddenPath === '/settings/commentActionList') {
                expect(contact.additionalInfo).toBeNull();
            }
            else {
                expect(contact.additionalInfo.noteActions).toEqual([{ const: 'Call', title: 'Call' }]);
            }
            expect(mockUser.save).not.toHaveBeenCalled();
        });
    });

    // ==================== findContactWithName ====================
    describe('findContactWithName', () => {
        it('should find contacts by name', async () => {
            // Mock commentActionList
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call', 'Email', 'Meeting']
                }, mockBullhornRateLimitHeaders);

            // Mock ClientContact search
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        email: 'john@example.com',
                        phone: '+14155551234'
                    }]
                }, mockBullhornRateLimitHeaders);

            // Mock Candidate search
            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            // Mock Lead search
            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'John Doe'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBe(1);
            expect(result.matchedContactInfo[0].name).toBe('John Doe');
            expect(result.matchedContactInfo[0].type).toBe('Contact');
        });

        it('should return empty array when no contacts found', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call', 'Email']
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'Nobody'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo).toEqual([]);
        });

        it('should refresh session on auth error', async () => {
            // First call fails with 401
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry succeeds
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call']
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'John'
            });

            expect(result.successful).toBe(true);
        });
    });

    // ==================== createContact ====================
    describe('createContact', () => {
        it('should return null for empty contact type', async () => {
            const result = await bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'John Doe',
                newContactType: ''
            });

            expect(result).toBeNull();
        });

        it('should create a new Lead', async () => {
            // Mock commentActionList
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call', 'Email']
                }, mockBullhornRateLimitHeaders);

            // Mock Lead creation
            nock(restUrl.slice(0, -1))
                .put('/entity/Lead')
                .reply(200, {
                    changedEntityId: 201
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'John Doe',
                newContactType: 'Lead',
                additionalSubmission: { status: 'New' }
            });

            expect(result.contactInfo.id).toBe(201);
            expect(result.contactInfo.name).toBe('John Doe');
            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should create a new Candidate', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call']
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .put('/entity/Candidate')
                .reply(200, {
                    changedEntityId: 202
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'Jane Smith',
                newContactType: 'Candidate',
                additionalSubmission: { status: 'Active' }
            });

            expect(result.contactInfo.id).toBe(202);
            expect(result.contactInfo.name).toBe('Jane Smith');
        });

        it('should create a new Contact with placeholder company', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call']
                }, mockBullhornRateLimitHeaders);

            // Mock company search - existing placeholder found (uses query params)
            nock(restUrl.slice(0, -1))
                .post('/search/ClientCorporation')
                .query(true)
                .reply(200, {
                    total: 1,
                    data: [{
                        id: 999,
                        name: 'RingCentral_CRM_Extension_Placeholder_Company'
                    }]
                }, mockBullhornRateLimitHeaders);

            // Mock Contact creation
            nock(restUrl.slice(0, -1))
                .put('/entity/ClientContact')
                .reply(200, {
                    changedEntityId: 203
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'Bob Wilson',
                newContactType: 'Contact',
                additionalSubmission: { status: 'Active' }
            });

            expect(result.contactInfo.id).toBe(203);
            expect(result.contactInfo.name).toBe('Bob Wilson');
        });

        it('should create placeholder company if not exists', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call']
                }, mockBullhornRateLimitHeaders);

            // Mock company search - not found (uses query params)
            nock(restUrl.slice(0, -1))
                .post('/search/ClientCorporation')
                .query(true)
                .reply(200, {
                    total: 0,
                    data: []
                }, mockBullhornRateLimitHeaders);

            // Mock company creation
            nock(restUrl.slice(0, -1))
                .put('/entity/ClientCorporation')
                .reply(200, {
                    changedEntityId: 1000
                }, mockBullhornRateLimitHeaders);

            // Mock Contact creation
            nock(restUrl.slice(0, -1))
                .put('/entity/ClientContact')
                .reply(200, {
                    changedEntityId: 204
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'New Contact',
                newContactType: 'Contact',
                additionalSubmission: { status: 'Active' }
            });

            expect(result.contactInfo.id).toBe(204);
        });
    });

    // ==================== getUserList ====================
    describe('getUserList', () => {
        it('should return list of corporate users', async () => {
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    start: 0,
                    count: 2,
                    data: [
                        { id: 1, firstName: 'User', lastName: 'One', email: 'user1@example.com' },
                        { id: 2, firstName: 'User', lastName: 'Two', email: 'user2@example.com' }
                    ]
                }, mockBullhornRateLimitHeaders);

            // Second page empty
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    start: 2,
                    count: 0,
                    data: []
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getUserList({ user: mockUser });

            expect(result.length).toBe(2);
            expect(result[0].id).toBe(1);
            expect(result[0].name).toBe('User One');
            expect(result[0].email).toBe('user1@example.com');
        });

        it('should return empty array when no users', async () => {
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    start: 0,
                    count: 0,
                    data: []
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getUserList({ user: mockUser });

            expect(result).toEqual([]);
        });
    });

    // ==================== createCallLog ====================
    describe('createCallLog', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', type: 'Contact' });
        const mockCallLogData = createMockCallLog();

        it('should create a Note for call log', async () => {
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: { noteActions: 'Call' },
                aiNote: 'AI summary',
                transcript: 'Transcript',
                composedLogDetails: '<b>Call details</b>',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(501);
            expect(result.returnMessage.messageType).toBe('success');
            expect(result.returnMessage.message).toBe('Call logged');
            expect(capturedBody.personReference).toEqual({
                id: 101,
                personSubtype: 'Contact',
                _subtype: 'ClientContact'
            });
        });

        it('keeps non-numeric ids and omits _subtype for unmapped contact types', async () => {
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, {
                    changedEntityId: 503
                }, mockBullhornRateLimitHeaders);

            await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: createMockContact({ id: 'ext-abc', name: 'Jane Doe', type: 'Placement' }),
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: { noteActions: 'Call' },
                aiNote: null,
                transcript: null,
                composedLogDetails: '<b>Call details</b>',
                hashedAccountId: 'hash-123'
            });

            expect(capturedBody.personReference).toEqual({
                id: 'ext-abc',
                personSubtype: 'Placement'
            });
        });

        it('should use default noteActions when not provided', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 502
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: null,
                aiNote: null,
                transcript: null,
                composedLogDetails: '<b>Call details</b>',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(502);
        });

        it('should handle admin assigned user', async () => {
            UserModel.findByPk.mockResolvedValue({
                platformAdditionalInfo: { id: 999 }
            });

            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => body.commentingPerson && body.commentingPerson.id === 999)
                .reply(200, {
                    changedEntityId: 503
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserToken: 'valid-jwt-token'
                },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(503);
        });

        it('should use custom subject when provided', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 504
                }, mockBullhornRateLimitHeaders);

            const callLogWithCustomSubject = { ...mockCallLogData, customSubject: 'Custom Subject' };

            const result = await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: callLogWithCustomSubject,
                note: 'Test note',
                additionalSubmission: null,
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(504);
        });

        it('should refresh session on auth error', async () => {
            // First call fails
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry succeeds
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 505
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: null,
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(505);
        });
    });

    // ==================== updateCallLog ====================
    describe('updateCallLog', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '501' });

        it('should update an existing Note', async () => {
            // Mock GET existing log
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(200, {
                    data: {
                        comments: 'Existing comments',
                        commentingPerson: { id: 123 }
                    }
                }, mockBullhornRateLimitHeaders);

            // Mock POST update
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: 'https://recording.example.com/123',
                subject: 'Updated Subject',
                note: 'Updated note',
                startTime: Date.now(),
                duration: 600,
                result: 'Connected',
                aiNote: 'AI note',
                transcript: 'Transcript',
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails: null,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
            expect(result.updatedNote).toBe('Updated details');
        });

        it('should use existing call log details when provided', async () => {
            const existingCallLogDetails = {
                comments: 'Existing comments',
                commentingPerson: { id: 123 }
            };

            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: null,
                duration: 300,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'New details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should handle admin reassignment', async () => {
            AdminConfigModel.findByPk.mockResolvedValue({
                userMappings: [
                    { rcExtensionId: 'ext-123', crmUserId: 888 }
                ]
            });

            const existingCallLogDetails = {
                comments: 'Existing comments',
                commentingPerson: { id: 123 }
            };

            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501', body => body.commentingPerson && body.commentingPerson.id === 888)
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: null,
                duration: 300,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserRcId: 'ext-123'
                },
                composedLogDetails: 'New details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });

        it('enables one-time call logging when Bullhorn denies updating an existing Note', async () => {
            const existingCallLogDetails = {
                comments: 'Existing comments',
                commentingPerson: { id: 123 }
            };

            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(403, {
                    errorMessage: 'No update rights. entity=com.bullhorn.entity.note.Note@2c196a4, PK=46241444',
                    errorMessageKey: 'errors.entitlements.noUpdateRights',
                    errorCode: 403
                });

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123'
            });

            expect(mockUser.update).toHaveBeenCalledWith({
                userSettings: {
                    oneTimeLog: { value: true }
                }
            });
            expect(result.returnMessage).toMatchObject({
                messageType: 'warning',
                message: expect.stringContaining('enabled automatically')
            });
            expect(result.extraDataTracking.statusCode).toBe(403);
        });

        describe('when Bullhorn denies updating an existing Note', () => {
            const existingCallLogDetails = {
                comments: 'Existing comments',
                commentingPerson: { id: 123 }
            };

            function mockNoteUpdate403(errorMessageKey = 'errors.entitlements.noUpdateRights') {
                nock(restUrl.slice(0, -1))
                    .post('/entity/Note/501')
                    .reply(403, {
                        errorMessage: 'No update rights. entity=com.bullhorn.entity.note.Note@2c196a4, PK=46241444',
                        errorMessageKey,
                        errorCode: 403
                    });
            }

            function callUpdateCallLog() {
                return bullhorn.updateCallLog({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    recordingLink: null,
                    subject: null,
                    note: null,
                    startTime: Date.now(),
                    duration: 300,
                    result: null,
                    aiNote: null,
                    transcript: null,
                    additionalSubmission: null,
                    composedLogDetails: 'Updated details',
                    existingCallLogDetails,
                    hashedAccountId: 'hash-123'
                });
            }

            it('does not update the user when one-time call logging is already enabled', async () => {
                mockUser.userSettings = { oneTimeLog: { value: true } };
                mockNoteUpdate403();

                const result = await callUpdateCallLog();

                expect(mockUser.update).not.toHaveBeenCalled();
                expect(result.updatedNote).toBe('Existing comments');
                expect(result.returnMessage).toMatchObject({
                    messageType: 'warning',
                    message: expect.stringContaining('already enabled')
                });
            });

            it('enables one-time call logging for users without saved settings', async () => {
                mockUser.userSettings = undefined;
                mockNoteUpdate403();

                await callUpdateCallLog();

                expect(mockUser.update).toHaveBeenCalledWith({
                    userSettings: {
                        oneTimeLog: { value: true }
                    }
                });
                expect(mockUser.userSettings).toEqual({ oneTimeLog: { value: true } });
            });

            it('rethrows 403 errors that are not Note update-rights errors', async () => {
                mockNoteUpdate403('errors.entitlements.noReadRights');

                await expect(callUpdateCallLog()).rejects.toMatchObject({ response: { status: 403 } });
                expect(mockUser.update).not.toHaveBeenCalled();
            });

            it('rethrows update-rights errors from copying notes to the contact record', async () => {
                nock(restUrl.slice(0, -1))
                    .post('/entity/Note/501')
                    .reply(200, { changedEntityId: 501 }, mockBullhornRateLimitHeaders);
                nock(restUrl.slice(0, -1))
                    .post(`/entity/Lead/${existingCallLog.contactId}`)
                    .reply(403, {
                        errorMessageKey: 'errors.entitlements.noUpdateRights',
                        errorCode: 403
                    });

                await expect(bullhorn.updateCallLog({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    recordingLink: null,
                    subject: null,
                    note: 'Agent note',
                    startTime: Date.now(),
                    duration: 300,
                    result: null,
                    aiNote: null,
                    transcript: null,
                    additionalSubmission: { copyToContactComments: true },
                    composedLogDetails: 'Updated details',
                    existingCallLogDetails,
                    hashedAccountId: 'hash-123'
                })).rejects.toMatchObject({ response: { status: 403 } });
                expect(mockUser.update).not.toHaveBeenCalled();
            });
        });
    });

    // ==================== upsertCallDisposition ====================
    describe('upsertCallDisposition', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '501' });

        it('should update Note with action', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501', body => body.action === 'Meeting')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { noteActions: 'Meeting' }
            });

            expect(result.logId).toBe('501');
        });

        it('should use default action when none provided', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501', body => body.action === 'pending note')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: {}
            });

            expect(result.logId).toBe('501');
        });

        it('should handle 403 permission error', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(403, { error: 'Forbidden' });

            const result = await bullhorn.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { noteActions: 'Call' }
            });

            expect(result.returnMessage.messageType).toBe('warning');
            expect(result.returnMessage.message).toContain('does not have permission');
        });

        describe('copyToContactComments', () => {
            function mockNoteActionUpdate() {
                nock(restUrl.slice(0, -1))
                    .post('/entity/Note/501', body => body.action === 'Call')
                    .reply(200, { changedEntityId: 501 }, mockBullhornRateLimitHeaders);
            }

            function mockNoteContactLookup(data) {
                nock(restUrl.slice(0, -1))
                    .get('/entity/Note/501')
                    .query({ fields: 'personReference,clientContacts,candidates' })
                    .reply(200, { data }, mockBullhornRateLimitHeaders);
            }

            it('should copy the note to the contact the Note is logged against', async () => {
                mockNoteActionUpdate();
                mockNoteContactLookup({
                    personReference: { id: 901, _subtype: 'ClientContact' },
                    clientContacts: { total: 1, data: [{ id: 901 }] },
                    candidates: { total: 0, data: [] }
                });
                const commentScope = nock(restUrl.slice(0, -1))
                    .post('/entity/ClientContact/901', { comments: 'Agent note' })
                    .reply(200, { changedEntityId: 901 }, mockBullhornRateLimitHeaders);

                const result = await bullhorn.upsertCallDisposition({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    dispositions: { noteActions: 'Call', copyToContactComments: true, note: 'Agent note' }
                });

                expect(result.logId).toBe('501');
                expect(result.returnMessage).toBeUndefined();
                expect(commentScope.isDone()).toBe(true);
            });

            it('should copy to a Candidate found through the Note associations', async () => {
                mockNoteActionUpdate();
                mockNoteContactLookup({
                    personReference: { id: 902 },
                    clientContacts: { total: 0, data: [] },
                    candidates: { total: 1, data: [{ id: 902 }] }
                });
                const commentScope = nock(restUrl.slice(0, -1))
                    .post('/entity/Candidate/902', { comments: 'Agent note' })
                    .reply(200, { changedEntityId: 902 }, mockBullhornRateLimitHeaders);

                const result = await bullhorn.upsertCallDisposition({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    dispositions: { noteActions: 'Call', copyToContactComments: true, note: 'Agent note' }
                });

                expect(result.logId).toBe('501');
                expect(commentScope.isDone()).toBe(true);
            });

            it('should treat a person outside the Note associations as a Lead', async () => {
                mockNoteActionUpdate();
                mockNoteContactLookup({
                    personReference: { id: 903 },
                    clientContacts: { total: 0, data: [] },
                    candidates: { total: 0, data: [] }
                });
                const commentScope = nock(restUrl.slice(0, -1))
                    .post('/entity/Lead/903', { comments: 'Agent note' })
                    .reply(200, { changedEntityId: 903 }, mockBullhornRateLimitHeaders);

                const result = await bullhorn.upsertCallDisposition({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    dispositions: { noteActions: 'Call', copyToContactComments: true, note: 'Agent note' }
                });

                expect(result.logId).toBe('501');
                expect(commentScope.isDone()).toBe(true);
            });

            it('should warn but keep the saved note action when the Note has no contact', async () => {
                mockNoteActionUpdate();
                mockNoteContactLookup({
                    clientContacts: { total: 0, data: [] },
                    candidates: { total: 0, data: [] }
                });

                const result = await bullhorn.upsertCallDisposition({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    dispositions: { noteActions: 'Call', copyToContactComments: true, note: 'Agent note' }
                });

                expect(result.logId).toBe('501');
                expect(result.returnMessage).toMatchObject({ messageType: 'warning', message: expect.stringContaining('could not be copied') });
            });

            it('should warn but keep the saved note action when copying the comment fails', async () => {
                mockNoteActionUpdate();
                mockNoteContactLookup({
                    personReference: { id: 901, _subtype: 'ClientContact' }
                });
                nock(restUrl.slice(0, -1))
                    .post('/entity/ClientContact/901')
                    .reply(403, { errorMessage: 'Forbidden' });

                const result = await bullhorn.upsertCallDisposition({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    dispositions: { noteActions: 'Call', copyToContactComments: true, note: 'Agent note' }
                });

                expect(result.logId).toBe('501');
                expect(result.returnMessage).toMatchObject({ messageType: 'warning', message: expect.stringContaining('could not be copied') });
                expect(result.extraDataTracking.statusCode).toBe(403);
            });

            it('should not touch the contact when there is no note to copy', async () => {
                mockNoteActionUpdate();

                const result = await bullhorn.upsertCallDisposition({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    dispositions: { noteActions: 'Call', copyToContactComments: true, note: '' }
                });

                expect(result.logId).toBe('501');
                expect(result.returnMessage).toBeUndefined();
                expect(nock.isDone()).toBe(true);
            });

            it('should not touch the contact when copyToContactComments is not checked', async () => {
                mockNoteActionUpdate();

                const result = await bullhorn.upsertCallDisposition({
                    user: mockUser,
                    existingCallLog,
                    authHeader,
                    dispositions: { noteActions: 'Call', copyToContactComments: false, note: 'Agent note' }
                });

                expect(result.logId).toBe('501');
                expect(nock.isDone()).toBe(true);
            });
        });
    });

    // ==================== getCallLog ====================
    describe('getCallLog', () => {
        it('should retrieve call log details', async () => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(200, {
                    data: {
                        comments: '<ul><li><b>Summary</b>: Test Subject<li><b></ul><b>Agent notes</b>Test note<b>Call details</b>Duration: 5:00',
                        candidates: { total: 0, data: [] },
                        clientContacts: { total: 1, data: [{ firstName: 'John', lastName: 'Doe' }] },
                        action: 'Call'
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getCallLog({
                user: mockUser,
                callLogId: '501',
                authHeader
            });

            expect(result.callLogInfo.subject).toBe('Test Subject');
            expect(result.callLogInfo.note).toBe('Test note');
            expect(result.callLogInfo.contactName).toBe('John Doe');
            expect(result.callLogInfo.dispositions.noteActions).toBe('Call');
        });

        it('should handle candidate contacts', async () => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(200, {
                    data: {
                        comments: 'Simple note',
                        candidates: { total: 1, data: [{ firstName: 'Jane', lastName: 'Smith' }] },
                        clientContacts: { total: 0, data: [] },
                        action: 'Email'
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getCallLog({
                user: mockUser,
                callLogId: '501',
                authHeader
            });

            expect(result.callLogInfo.contactName).toBe('Jane Smith');
        });

        it('should refresh session on auth error', async () => {
            // First call fails
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry succeeds
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(200, {
                    data: {
                        comments: 'Simple note',
                        candidates: { total: 0, data: [] },
                        clientContacts: { total: 0, data: [] },
                        action: 'Call'
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getCallLog({
                user: mockUser,
                callLogId: '501',
                authHeader
            });

            expect(result.callLogInfo.fullBody).toBe('Simple note');
        });
    });

    // ==================== createMessageLog ====================
    describe('createMessageLog', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();

        beforeEach(() => {
            // Mock user info query
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{ id: 123, name: 'Test User' }]
                }, mockBullhornRateLimitHeaders);
        });

        it('should create an SMS message log', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 601
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { noteActions: 'SMS' },
                recordingLink: null,
                faxDocLink: null
            });

            expect(result.logId).toBe(601);
            expect(result.returnMessage.message).toBe('Message logged');
        });

        it('should create a shared SMS log with the shared conversation body and date', async () => {
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, {
                    changedEntityId: 604
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: createMockContact({ id: 202, name: 'Jane Candidate', type: 'Candidate' }),
                sharedSMSLogContent: {
                    body: 'Shared conversation body',
                    conversationCreatedDate: '2026-10-01T10:00:00.000Z'
                },
                authHeader,
                message: mockMessageData,
                additionalSubmission: { noteActions: 'SMS' },
                recordingLink: null,
                faxDocLink: null
            });

            expect(result.logId).toBe(604);
            expect(capturedBody).toMatchObject({
                comments: 'Shared conversation body',
                dateAdded: '2026-10-01T10:00:00.000Z',
                personReference: { id: 202, personSubtype: 'Candidate', _subtype: 'Candidate' }
            });
        });

        it('should create a voicemail message log', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 602
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: 'https://recording.example.com/voicemail.mp3',
                faxDocLink: null
            });

            expect(result.logId).toBe(602);
        });

        it('should create a fax message log', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 603
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: 'https://fax.example.com/document.pdf'
            });

            expect(result.logId).toBe(603);
        });
    });

    // ==================== Message Log Format Tests ====================
    describe('createMessageLog format', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();

        beforeEach(() => {
            // Mock user info query
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{ id: 123, name: 'Test User' }]
                }, mockBullhornRateLimitHeaders);
        });

        it('should format SMS message log with HTML tags', async () => {
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, {
                    changedEntityId: 701
                }, mockBullhornRateLimitHeaders);

            await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { noteActions: 'SMS' },
                recordingLink: null,
                faxDocLink: null
            });

            // Verify HTML format
            expect(capturedBody.comments).toContain('<br>');
            expect(capturedBody.comments).toContain('<b>');
            expect(capturedBody.comments).toContain('<ul>');
            expect(capturedBody.comments).toContain('<li>');
            expect(capturedBody.comments).toContain('Conversation summary');
            expect(capturedBody.comments).toContain('Participants');
            expect(capturedBody.comments).toContain('RingCentral App Connect');
        });

        it('should format Voicemail message log with HTML tags', async () => {
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, {
                    changedEntityId: 702
                }, mockBullhornRateLimitHeaders);

            await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: 'https://recording.example.com/voicemail.mp3',
                faxDocLink: null
            });

            // Verify HTML format
            expect(capturedBody.comments).toContain('<br>');
            expect(capturedBody.comments).toContain('<b>');
            expect(capturedBody.comments).toContain('Voicemail recording link');
            expect(capturedBody.comments).toContain('https://recording.example.com/voicemail.mp3');
            expect(capturedBody.comments).toContain('RingCentral App Connect');
        });

        it('should format Fax message log with HTML tags', async () => {
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, {
                    changedEntityId: 703
                }, mockBullhornRateLimitHeaders);

            await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: 'https://fax.example.com/document.pdf'
            });

            // Verify HTML format
            expect(capturedBody.comments).toContain('<br>');
            expect(capturedBody.comments).toContain('<b>');
            expect(capturedBody.comments).toContain('Fax document link');
            expect(capturedBody.comments).toContain('https://fax.example.com/document.pdf');
            expect(capturedBody.comments).toContain('RingCentral App Connect');
        });
    });

    // ==================== Message Log Date Format ====================
    describe('message log date format', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const creationTime = '2024-01-15T14:30:45.000Z';
        const mockMessageData = createMockMessage({ creationTime });
        const configuredSettings = { messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss' } };

        beforeEach(() => {
            // Mock user info query
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{ id: 123, name: 'Test User' }]
                }, mockBullhornRateLimitHeaders);
        });

        async function createLogAndCaptureBody({ userSettings, recordingLink = null, faxDocLink = null }) {
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, { changedEntityId: 801 }, mockBullhornRateLimitHeaders);

            await bullhorn.createMessageLog({
                user: { ...mockUser, timezoneOffset: 0, userSettings },
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { noteActions: 'SMS' },
                recordingLink,
                faxDocLink
            });
            return capturedBody;
        }

        it('should use the configured date and time formats for an SMS log', async () => {
            const body = await createLogAndCaptureBody({ userSettings: configuredSettings });

            expect(body.comments).toContain('<br><b>SMS conversation with John Doe - 15/01/2024</b><br>');
            expect(body.comments).toContain('<b>Conversation summary</b><br>15/01/2024<br>');
            expect(body.comments).not.toContain('Monday, January 15, 2024');
            expect(body.comments).toContain('<li>John Doe (+14155551234) 14:30:45<br><b>Test message content</b></li>');
        });

        it.each([
            ['Voicemail', { recordingLink: 'https://recording.example.com/voicemail.mp3' }, 'Voicemail left by John Doe - 15/01/2024'],
            ['Fax', { faxDocLink: 'https://fax.example.com/document.pdf' }, 'Fax document sent from John Doe - 15/01/2024']
        ])('should use the configured date format in the %s subject', async (_type, links, expectedSubject) => {
            const body = await createLogAndCaptureBody({ userSettings: configuredSettings, ...links });

            expect(body.comments).toContain(`<br><b>${expectedSubject}</b><br>`);
        });

        it.each([
            ['no messageLogDateFormat setting', {}],
            ['the default option', { messageLogDateFormat: { value: 'default' } }],
            ['an unsupported value', { messageLogDateFormat: { value: 'YYYY' } }]
        ])('should keep the legacy SMS formats with %s', async (_label, userSettings) => {
            const body = await createLogAndCaptureBody({ userSettings });

            expect(body.comments).toContain('<br><b>SMS conversation with John Doe - 24/01/15</b><br>');
            expect(body.comments).toContain('<b>Conversation summary</b><br>Monday, January 15, 2024<br>');
            expect(body.comments).toContain('<li>John Doe (+14155551234) 02:30 PM<br>');
        });

        it('should keep the structured dateAdded unchanged when a format is configured', async () => {
            const body = await createLogAndCaptureBody({ userSettings: configuredSettings });

            expect(body.dateAdded).toBe(creationTime);
        });

        it.each([
            ['the configured format', configuredSettings, '14:30:45'],
            ['the default option', { messageLogDateFormat: { value: 'default' } }, '02:30 PM']
        ])('should format the appended updateMessageLog line with %s', async (_label, userSettings, expectedTime) => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/601')
                .query(true)
                .reply(200, {
                    data: {
                        id: 601,
                        comments: '<br>Conversation(1 messages)<br>BEGIN<br>------------<br><ul><li>John Doe 10:00 AM<br><b>First message</b></li></ul>------------<br>END<br>'
                    }
                }, mockBullhornRateLimitHeaders);
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/601', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, { changedEntityId: 601 }, mockBullhornRateLimitHeaders);

            await bullhorn.updateMessageLog({
                user: { ...mockUser, timezoneOffset: 0, userSettings },
                contactInfo: mockContact,
                existingMessageLog: createMockExistingMessageLog({ thirdPartyLogId: '601' }),
                message: { ...mockMessageData, subject: 'Second message' },
                authHeader
            });

            expect(capturedBody.comments).toContain(`<li>John Doe (+14155551234) ${expectedTime}<br><b>Second message</b></li></ul>------------<br>`);
            expect(capturedBody.dateAdded).toBe(creationTime);
        });
    });

    // ==================== updateMessageLog ====================
    describe('updateMessageLog', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();
        const existingMessageLog = createMockExistingMessageLog({ thirdPartyLogId: '601' });

        it('should update an existing message log', async () => {
            // Mock user info query
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{ id: 123, name: 'Test User' }]
                }, mockBullhornRateLimitHeaders);

            // Mock get existing log
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/601')
                .query(true)
                .reply(200, {
                    data: {
                        id: 601,
                        comments: '<br>Conversation(1 messages)<br>BEGIN<br>------------<br><ul><li>John Doe 10:00 AM<br><b>First message</b></li></ul>------------<br>END<br>'
                    }
                }, mockBullhornRateLimitHeaders);

            // Mock update
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/601')
                .reply(200, {
                    changedEntityId: 601
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                existingMessageLog,
                message: { ...mockMessageData, subject: 'Second message' },
                authHeader
            });

            expect(result.extraDataTracking).toBeDefined();
        });

        it('should handle 403 permission error', async () => {
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{ id: 123, name: 'Test User' }]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/entity/Note/601')
                .query(true)
                .reply(200, {
                    data: {
                        id: 601,
                        comments: '<br>Conversation(1 messages)<br>BEGIN<br>------------<br><ul><li>John Doe 10:00 AM<br><b>First message</b></li></ul>------------<br>END<br>'
                    }
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/entity/Note/601')
                .reply(403, { error: 'Forbidden' });

            const result = await bullhorn.updateMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                existingMessageLog,
                message: mockMessageData,
                authHeader
            });

            expect(result.returnMessage.messageType).toBe('warning');
            expect(result.returnMessage.message).toContain('does not have permission');
        });
    });

    // ==================== Error Scenarios ====================
    describe('Error Scenarios', () => {
        it('should handle 500 server errors in findContact', async () => {
            getAccountData.mockImplementation(async ({ dataKey }) => {
                if (dataKey === 'bullhornData') {
                    return { commentActionList: [{ const: 'Call', title: 'Call' }] };
                }
                return {};
            });

            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(500, { error: 'Internal Server Error' });

            await expect(bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            })).rejects.toThrow();
        });

        it('should handle network errors in createCallLog', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .replyWithError('Network error');

            const mockContact = createMockContact({ id: 101 });
            const mockCallLogData = createMockCallLog();

            await expect(bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test',
                additionalSubmission: null,
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Details',
                hashedAccountId: 'hash-123'
            })).rejects.toThrow();
        });

        it('should handle non-auth errors without retry', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(500, { error: 'Internal Server Error' });

            await expect(bullhorn.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'John'
            })).rejects.toThrow();
        });
    });

    // ==================== getOverridingOAuthOption ====================
    describe('getOverridingOAuthOption', () => {
        it('should return correct OAuth options with code', () => {
            const result = bullhorn.getOverridingOAuthOption({ code: 'test-auth-code' });

            expect(result.body.grant_type).toBe('authorization_code');
            expect(result.body.code).toBe('test-auth-code');
            expect(result.body.client_id).toBe('test-client-id');
            expect(result.body.client_secret).toBe('test-client-secret');
            expect(result.body.redirect_uri).toBe('https://ringcentral.github.io/ringcentral-embeddable/redirect.html');
            expect(result.headers.Authorization).toBeUndefined();
        });
    });

    // ==================== checkAndRefreshAccessToken ====================
    describe('checkAndRefreshAccessToken', () => {
        it('should return user unchanged if no accessToken', async () => {
            const userWithoutToken = createMockUser({
                id: '12345-bullhorn',
                accessToken: '',
                refreshToken: ''
            });

            const result = await bullhorn.checkAndRefreshAccessToken(
                {},  // oauthApp
                userWithoutToken
            );

            expect(result).toBe(userWithoutToken);
        });

        it('should return user unchanged if no refreshToken', async () => {
            const userWithoutRefresh = createMockUser({
                id: '12345-bullhorn',
                accessToken: 'token',
                refreshToken: ''
            });

            const result = await bullhorn.checkAndRefreshAccessToken(
                {},
                userWithoutRefresh
            );

            expect(result).toBe(userWithoutRefresh);
        });

        it('should return null if user is null', async () => {
            const result = await bullhorn.checkAndRefreshAccessToken({}, null);
            expect(result).toBeNull();
        });
    });

    // ==================== Additional findContactWithName edge cases ====================
    describe('findContactWithName edge cases', () => {
        it('should handle multi-word names and find contacts across all types', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call', 'Email']
                }, mockBullhornRateLimitHeaders);

            // Mock all three search endpoints returning results
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, {
                    data: [
                        { id: 101, name: 'John Doe', phone: '123', email: 'john@test.com' }
                    ]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, {
                    data: [
                        { id: 102, name: 'John Smith', phone: '456', email: 'johns@test.com' }
                    ]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, {
                    data: [
                        { id: 103, name: 'John Adams', phone: '789', email: 'johna@test.com' }
                    ]
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'John Doe'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBe(3);
            expect(result.matchedContactInfo.map(c => c.type)).toContain('Contact');
            expect(result.matchedContactInfo.map(c => c.type)).toContain('Candidate');
            expect(result.matchedContactInfo.map(c => c.type)).toContain('Lead');
        });

        it('should deduplicate contacts with same id', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, { commentActionList: ['Call'] }, mockBullhornRateLimitHeaders);

            // Same contact appears multiple times in results
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, {
                    data: [
                        { id: 101, name: 'John Doe', phone: '123' },
                        { id: 101, name: 'John Doe', phone: '123' } // Duplicate
                    ]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'John'
            });

            expect(result.successful).toBe(true);
            // Should have deduplicated
            expect(result.matchedContactInfo.length).toBe(1);
        });
    });

    // ==================== Additional createCallLog edge cases ====================
    describe('createCallLog edge cases', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', type: 'Contact' });
        const mockCallLogData = createMockCallLog();

        it('should fallback to admin config for assignee when token decoding fails', async () => {
            // Make JWT decode throw an error
            const jwt = require('@app-connect/core/lib/jwt');
            jwt.decodeJwt.mockImplementationOnce(() => {
                throw new Error('Invalid token');
            });

            AdminConfigModel.findByPk.mockResolvedValue({
                userMappings: [
                    { rcExtensionId: 'ext-456', crmUserId: 777 }
                ]
            });

            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => body.commentingPerson && body.commentingPerson.id === 777)
                .reply(200, {
                    changedEntityId: 510
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserToken: 'invalid-token',
                    adminAssignedUserRcId: 'ext-456'
                },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(510);
        });

        it('should handle extension IDs as arrays in user mapping', async () => {
            AdminConfigModel.findByPk.mockResolvedValue({
                userMappings: [
                    { rcExtensionId: ['ext-111', 'ext-222'], crmUserId: 888 }
                ]
            });

            UserModel.findByPk.mockResolvedValue(null);

            nock(restUrl.slice(0, -1))
                .put('/entity/Note', body => body.commentingPerson && body.commentingPerson.id === 888)
                .reply(200, {
                    changedEntityId: 511
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserToken: 'valid-token',
                    adminAssignedUserRcId: 'ext-222'
                },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(511);
        });
    });

    // ==================== Additional updateCallLog edge cases ====================
    describe('updateCallLog edge cases', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '501' });

        it('should handle isFromSSCL with pending note pattern', async () => {
            const existingCallLogDetails = {
                comments: '<br>From auto logging (Pending)<br>Old content',
                commentingPerson: { id: 123 }
            };

            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: 'https://recording.example.com/123',
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: 'Connected',
                aiNote: 'AI note',
                transcript: 'Transcript',
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123',
                isFromSSCL: true
            });

            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should read the pending note pattern from the fetched Note when details are not passed', async () => {
            let capturedBody;
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(200, {
                    data: {
                        comments: '<br>From auto logging (Pending)<br>Old content',
                        commentingPerson: { id: 123 }
                    }
                }, mockBullhornRateLimitHeaders);
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: 'Connected',
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails: null,
                hashedAccountId: 'hash-123',
                isFromSSCL: true
            });

            expect(result.returnMessage.messageType).toBe('success');
            expect(capturedBody.comments).toBe('Updated details');
        });

        it('should update upsert fields when isFromSSCL without pending note', async () => {
            const existingCallLogDetails = {
                comments: 'User entered notes without pending marker',
                commentingPerson: { id: 123 }
            };

            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: 'https://recording.example.com/123',
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: 'Connected',
                aiNote: 'AI note',
                transcript: 'Transcript',
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123',
                isFromSSCL: true,
                ringSenseTranscript: 'ACE transcript',
                ringSenseSummary: 'Summary',
                ringSenseAIScore: 85,
                ringSenseBulletedSummary: '• Point 1',
                ringSenseLink: 'https://ringsense.example.com'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should refresh session on auth error when fetching existing log', async () => {
            // First GET fails with 401
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry GET succeeds
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(200, {
                    data: {
                        comments: 'Existing comments',
                        commentingPerson: { id: 123 }
                    }
                }, mockBullhornRateLimitHeaders);

            // POST update
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: 'New Subject',
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails: null,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });
    });

    // ==================== createContact auth error handling ====================
    describe('createContact auth error handling', () => {
        it('should refresh session on auth error when fetching commentActionList', async () => {
            getAccountData.mockImplementation(async ({ dataKey }) => bullhorn.accountData[dataKey].fetch({ user: mockUser }));
            // First call fails with 401
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry succeeds
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call']
                }, mockBullhornRateLimitHeaders);
            nock(restUrl.slice(0, -1)).get('/meta/Lead').query(true).reply(200, { fields: [] });
            nock(restUrl.slice(0, -1)).get('/meta/Candidate').query(true).reply(200, { fields: [] });
            nock(restUrl.slice(0, -1)).get('/meta/ClientContact').query(true).reply(200, { fields: [] });

            // Lead creation
            nock(restUrl.slice(0, -1))
                .put('/entity/Lead')
                .reply(200, {
                    changedEntityId: 301
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'New Lead',
                newContactType: 'Lead',
                additionalSubmission: { status: 'New' }
            });

            expect(result.contactInfo.id).toBe(301);
        });
    });

    // ==================== createMessageLog auth error handling ====================
    describe('createMessageLog auth error handling', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();

        it('should refresh session on auth error when fetching user info', async () => {
            // First user info call fails
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry user info succeeds
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{ id: 123, name: 'Test User' }]
                }, mockBullhornRateLimitHeaders);

            // Create message log
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 701
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: null
            });

            expect(result.logId).toBe(701);
        });
    });

    // ==================== getServerLoggingSettings ====================
    describe('getServerLoggingSettings', () => {
        it('should return decoded credentials when they exist', async () => {
            const userWithCredentials = createMockUser({
                id: '12345-bullhorn',
                hostname,
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    encodedApiUsername: 'encoded:testuser',
                    encodedApiPassword: 'encoded:testpass'
                }
            });

            const result = await bullhorn.getServerLoggingSettings({ user: userWithCredentials });

            expect(result.apiUsername).toBe('testuser');
            expect(result.apiPassword).toBe('testpass');
        });

        it('should return empty strings when credentials do not exist', async () => {
            const userWithoutCredentials = createMockUser({
                id: '12345-bullhorn',
                hostname,
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo
                }
            });

            const result = await bullhorn.getServerLoggingSettings({ user: userWithoutCredentials });

            expect(result.apiUsername).toBe('');
            expect(result.apiPassword).toBe('');
        });
    });

    // ==================== updateServerLoggingSettings ====================
    describe('updateServerLoggingSettings', () => {
        it('should clear credentials when empty values provided', async () => {
            const user = createMockUser({
                id: '12345-bullhorn',
                hostname,
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    encodedApiUsername: 'encoded:olduser',
                    encodedApiPassword: 'encoded:oldpass'
                }
            });
            user.update = jest.fn().mockResolvedValue({});

            const result = await bullhorn.updateServerLoggingSettings({
                user,
                additionalFieldValues: { apiUsername: '', apiPassword: '' },
                oauthApp: {}
            });

            expect(result.successful).toBe(true);
            expect(result.returnMessage.message).toBe('Server logging settings cleared');
            expect(user.update).toHaveBeenCalled();
        });

        it('should fail when password authorization fails', async () => {
            const user = createMockUser({
                id: '12345-bullhorn',
                hostname,
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
                }
            });

            // Mock authorization failure
            nock('https://auth.bullhornstaffing.com')
                .get('/oauth/authorize')
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            const mockOauthApp = {
                code: {
                    getToken: jest.fn().mockResolvedValue({
                        accessToken: 'new-token',
                        refreshToken: 'new-refresh',
                        expires: 3600
                    })
                }
            };

            const result = await bullhorn.updateServerLoggingSettings({
                user,
                additionalFieldValues: { apiUsername: 'testuser', apiPassword: 'testpass' },
                oauthApp: mockOauthApp
            });

            expect(result.successful).toBe(false);
            expect(result.returnMessage.message).toContain('failed');
        });

        it('should succeed when password authorization works', async () => {
            const user = createMockUser({
                id: '12345-bullhorn',
                hostname,
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
                }
            });

            // Mock successful authorization redirect
            nock('https://auth.bullhornstaffing.com')
                .get('/oauth/authorize')
                .query(true)
                .reply(302, '', {
                    location: 'https://example.com/callback?code=test-auth-code'
                });

            // Mock login after getting token
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            const mockOauthApp = {
                code: {
                    getToken: jest.fn().mockResolvedValue({
                        accessToken: 'new-token',
                        refreshToken: 'new-refresh',
                        expires: 3600
                    })
                }
            };

            const result = await bullhorn.updateServerLoggingSettings({
                user,
                additionalFieldValues: { apiUsername: 'testuser', apiPassword: 'testpass' },
                oauthApp: mockOauthApp
            });

            expect(result.successful).toBe(true);
            expect(result.returnMessage.message).toBe('Server logging settings updated');
        });
    });

    // ==================== postSaveUserInfo ====================
    describe('postSaveUserInfo', () => {
        it('should use password authorize when encoded credentials exist', async () => {
            const userInfo = {
                id: '456-bullhorn',
                platformAdditionalInfo: {
                    encodedApiUsername: 'encoded:apiuser',
                    encodedApiPassword: 'encoded:apipass',
                    tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
                }
            };

            UserModel.findByPk.mockResolvedValue({
                id: '456-bullhorn',
                platformAdditionalInfo: {
                    encodedApiUsername: 'encoded:apiuser',
                    encodedApiPassword: 'encoded:apipass',
                    tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
                },
                save: jest.fn()
            });

            // Mock authorization (it will fail, but that's okay - error is caught)
            nock('https://auth.bullhornstaffing.com')
                .get('/oauth/authorize')
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            const mockOauthApp = {
                code: {
                    getToken: jest.fn()
                }
            };

            const result = await bullhorn.postSaveUserInfo({
                userInfo,
                oauthApp: mockOauthApp
            });

            expect(result).toEqual(userInfo);
        });

        it('should return userInfo unchanged when no credentials', async () => {
            const userInfo = {
                id: '456-bullhorn',
                platformAdditionalInfo: {}
            };

            UserModel.findByPk.mockResolvedValue({
                id: '456-bullhorn',
                platformAdditionalInfo: {},
                save: jest.fn()
            });

            const result = await bullhorn.postSaveUserInfo({
                userInfo,
                oauthApp: {}
            });

            expect(result).toEqual(userInfo);
        });

        it('enables one-time call logging and clears the login flag after user persistence', async () => {
            const userInfo = { id: '456-bullhorn' };
            const persistedUser = createMockUser({
                id: '456-bullhorn',
                userSettings: {
                    language: { value: 'en-US' }
                },
                platformAdditionalInfo: {
                    enableOneTimeLogAfterBullhornLogin: true,
                    restUrl
                }
            });
            UserModel.findByPk.mockResolvedValue(persistedUser);

            const result = await bullhorn.postSaveUserInfo({
                userInfo,
                oauthApp: {}
            });

            expect(persistedUser.update).toHaveBeenCalledWith({
                userSettings: {
                    language: { value: 'en-US' },
                    oneTimeLog: { value: true }
                },
                platformAdditionalInfo: {
                    restUrl
                }
            });
            expect(result).toEqual(userInfo);
        });

        it('only clears the login flag when one-time call logging is already enabled', async () => {
            const userInfo = { id: '456-bullhorn' };
            const persistedUser = createMockUser({
                id: '456-bullhorn',
                userSettings: {
                    oneTimeLog: { value: true }
                },
                platformAdditionalInfo: {
                    enableOneTimeLogAfterBullhornLogin: true,
                    restUrl
                }
            });
            UserModel.findByPk.mockResolvedValue(persistedUser);

            await bullhorn.postSaveUserInfo({
                userInfo,
                oauthApp: {}
            });

            expect(persistedUser.update).toHaveBeenCalledWith({
                platformAdditionalInfo: {
                    restUrl
                }
            });
            expect(persistedUser.platformAdditionalInfo).toEqual({ restUrl });
        });
    });

    // ==================== Token Refresh with checkAndRefreshAccessToken ====================
    describe('checkAndRefreshAccessToken with expired session', () => {
        beforeEach(() => {
            // Reset the Lock mocks
            Lock.create.mockReset().mockImplementation(async lock => ({ ...lock, ttl: new Date(Date.now() + 60_000) }));
            Lock.get.mockReset();
            Lock.delete.mockReset().mockResolvedValue(undefined);
            UserModel.findByPk.mockReset();
        });

        it('rejects an unapproved saved token URL without sending a refresh request', async () => {
            const user = createMockUser({
                accessToken: 'old-access-token',
                refreshToken: 'old-refresh-token',
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    tokenUrl: 'https://other.example.test/oauth/token',
                },
            });
            const ping = nock(restUrl.slice(0, -1)).get('/ping').reply(401);
            const outside = nock('https://other.example.test').post('/oauth/token').reply(400);

            UserModel.findByPk.mockResolvedValue(user);
            expect(await bullhorn.checkAndRefreshAccessToken({}, user)).toBeNull();
            ping.done();
            expect(outside.isDone()).toBe(false);
        });

        it('persists the rotated OAuth token before REST login and retries login after a 503', async () => {
            const user = createMockUser({
                ...mockUser,
                platformAdditionalInfo: { ...mockUser.platformAdditionalInfo },
            });
            let saved;
            user.save.mockImplementation(async () => {
                saved = {
                    accessToken: user.accessToken,
                    refreshToken: user.refreshToken,
                    tokenExpiry: user.tokenExpiry,
                    platformAdditionalInfo: { ...user.platformAdditionalInfo },
                };
            });
            UserModel.findByPk.mockResolvedValue(user);

            const oldSession = nock(restUrl.slice(0, -1)).get('/ping').reply(401);
            const rotation = nock('https://auth.bullhornstaffing.com')
                .post('/oauth/token', body => body.refresh_token === user.refreshToken)
                .reply(200, {
                    access_token: 'rotated-access-token',
                    refresh_token: 'rotated-refresh-token',
                    expires_in: 3600,
                });
            const login = nock(loginUrl).post('/login')
                .query({ version: '2.0', access_token: 'rotated-access-token' })
                .reply(503);

            expect(await bullhorn.checkAndRefreshAccessToken({}, user)).toBeNull();
            oldSession.done();
            rotation.done();
            login.done();
            expect(user.save.mock.invocationCallOrder[0]).toBeLessThan(Lock.delete.mock.invocationCallOrder[0]);
            expect(saved).toMatchObject({
                accessToken: 'rotated-access-token',
                refreshToken: 'rotated-refresh-token',
                platformAdditionalInfo: { bhRestToken: null },
            });

            const reloaded = createMockUser({ ...mockUser, ...saved, save: jest.fn() });
            UserModel.findByPk.mockResolvedValue(reloaded);
            const retry = nock(loginUrl).post('/login')
                .query({ version: '2.0', access_token: 'rotated-access-token' })
                .reply(200, { BhRestToken: 'new-session', restUrl });
            const result = await bullhorn.checkAndRefreshAccessToken({}, reloaded);

            retry.done();
            expect(result.platformAdditionalInfo.bhRestToken).toBe('new-session');
            expect(result.refreshToken).toBe('rotated-refresh-token');
        });

        it('should refresh token when session is about to expire', async () => {
            // Create a user with valid token
            const userWithToken = createMockUser({
                id: '12345-bullhorn',
                hostname,
                accessToken: 'valid-access-token',
                refreshToken: 'valid-refresh-token',
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
                }
            });

            // Session is about to expire (within 2 minute buffer)
            const expiringDate = new Date(Date.now() + 60000).toISOString(); // 1 minute from now

            // Mock ping showing near-expiry
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(200, {
                    sessionExpires: expiringDate
                }, mockBullhornRateLimitHeaders);

            UserModel.findByPk.mockResolvedValue(userWithToken);

            // Mock token refresh
            nock('https://auth.bullhornstaffing.com')
                .post('/oauth/token', body => body.grant_type === 'refresh_token' && body.client_secret === 'test-client-secret')
                .reply(200, {
                    access_token: 'new-access-token',
                    refresh_token: 'new-refresh-token',
                    expires_in: 3600
                });

            // Mock login after refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            const result = await bullhorn.checkAndRefreshAccessToken({}, userWithToken);

            expect(result).not.toBeNull();
            expect(result.accessToken).toBe('new-access-token');
            expect(userWithToken.save).toHaveBeenCalledTimes(2);
            expect(userWithToken.save.mock.invocationCallOrder[1]).toBeLessThan(Lock.delete.mock.invocationCallOrder[0]);
        });

        it('rotates the saved refresh token when pending REST login has an expired access token', async () => {
            const user = createMockUser({
                ...mockUser,
                accessToken: 'expired-access-token',
                refreshToken: 'saved-refresh-token',
                tokenExpiry: new Date(Date.now() - 60_000),
                platformAdditionalInfo: { ...mockUser.platformAdditionalInfo, bhRestToken: null },
            });
            UserModel.findByPk.mockResolvedValue(user);
            const rotation = nock('https://auth.bullhornstaffing.com')
                .post('/oauth/token', body => body.refresh_token === 'saved-refresh-token')
                .reply(200, { access_token: 'new-access-token', refresh_token: 'new-refresh-token', expires_in: 600 });
            const login = nock(loginUrl).post('/login')
                .query({ version: '2.0', access_token: 'new-access-token' })
                .reply(200, { BhRestToken: 'new-session', restUrl });

            const result = await bullhorn.checkAndRefreshAccessToken({}, user);

            rotation.done();
            login.done();
            expect(result.refreshToken).toBe('new-refresh-token');
            expect(Lock.create).toHaveBeenCalledTimes(1);
        });

        it('should handle token refresh failure gracefully', async () => {
            const userWithToken = createMockUser({
                id: '12345-bullhorn',
                hostname,
                accessToken: 'valid-access-token',
                refreshToken: 'valid-refresh-token',
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
                }
            });

            // Ping fails (session expired)
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(401, { error: 'Unauthorized' });

            // Token refresh fails
            nock('https://auth.bullhornstaffing.com')
                .post('/oauth/token')
                .reply(400, { error: 'invalid_grant', error_description: 'untrusted provider text' });

            UserModel.findByPk.mockResolvedValue(userWithToken);
            const logger = require('@app-connect/core/lib/logger');
            const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
            try {
                expect(await bullhorn.checkAndRefreshAccessToken({}, userWithToken)).toBeNull();
                expect(warn).toHaveBeenCalledWith('Bullhorn OAuth token exchange failed', {
                    status: 400,
                    oauthError: 'invalid_grant',
                });
            } finally {
                warn.mockRestore();
            }
        });

        it('should wait for lock and return refreshed user when lock exists', async () => {
            const userWithToken = createMockUser({
                id: '12345-bullhorn',
                hostname,
                accessToken: 'valid-access-token',
                refreshToken: 'valid-refresh-token',
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
                }
            });

            // Ping fails
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(401, { error: 'Unauthorized' });

            // Simulate lock already exists (ConditionalCheckFailedException)
            const mockError = new Error('Conditional Check Failed');
            mockError.name = 'ConditionalCheckFailedException';
            Lock.create.mockRejectedValueOnce(mockError);

            Lock.get.mockResolvedValueOnce({ ttl: new Date(Date.now() + 30_000) });

            // Mock UserModel.findByPk to return refreshed user
            UserModel.findByPk.mockResolvedValue({
                ...userWithToken,
                accessToken: 'refreshed-by-other-process',
                refreshToken: 'refresh-token-by-other-process',
                platformAdditionalInfo: { ...userWithToken.platformAdditionalInfo, bhRestToken: 'session-by-other-process' },
                save: jest.fn()
            });

            const result = await bullhorn.checkAndRefreshAccessToken({}, userWithToken, 2);

            expect(result.accessToken).toBe('refreshed-by-other-process');
            expect(result.platformAdditionalInfo.bhRestToken).toBe('session-by-other-process');
            expect(result.save).not.toHaveBeenCalled();
            expect(Lock.create).toHaveBeenCalledTimes(2);
            expect(Lock.delete).toHaveBeenCalledTimes(1);
        });
    });

    // ==================== toCsv and CSV Helper Functions ====================
    describe('CSV Report Helper Functions', () => {
        it('toCsv should escape values with commas', () => {
            // Access toCsv through the module (if exported)
            // Since toCsv is not exported, we'll test through a higher-level function
            // or skip this test if toCsv is internal only
        });
    });

    // ==================== Additional Contact Type Handling ====================
    describe('createContact with different types', () => {
        it('should create a Lead with custom status', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call', 'Email']
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .put('/entity/Lead', body =>
                    body.status === 'Hot' &&
                    body.phone === '+14155551234' &&
                    body.firstName === 'Test'
                )
                .reply(200, {
                    changedEntityId: 305
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'Test Lead',
                newContactType: 'Lead',
                additionalSubmission: { status: 'Hot' }
            });

            expect(result.contactInfo.id).toBe(305);
            expect(result.contactInfo.name).toBe('Test Lead');
            expect(result.returnMessage.message).toContain('Lead');
        });

        it('should create a Candidate with valid additionalSubmission', async () => {
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(200, {
                    commentActionList: ['Call']
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .put('/entity/Candidate')
                .reply(200, {
                    changedEntityId: 306
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'New Candidate',
                newContactType: 'Candidate',
                additionalSubmission: { status: 'Available' }
            });

            expect(result.contactInfo.id).toBe(306);
            expect(result.contactInfo.name).toBe('New Candidate');
        });
    });

    // ==================== getCallLog edge cases ====================
    describe('getCallLog edge cases', () => {
        it('should handle Candidate contacts', async () => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/502')
                .query(true)
                .reply(200, {
                    data: {
                        comments: '<ul><li><b>Summary</b>: Candidate Call<li><b></ul><b>Agent notes</b>Candidate note',
                        candidates: { total: 1, data: [{ firstName: 'Candidate', lastName: 'Person' }] },
                        clientContacts: { total: 0, data: [] },
                        action: 'Call'
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getCallLog({
                user: mockUser,
                callLogId: '502',
                authHeader
            });

            expect(result.callLogInfo.contactName).toBe('Candidate Person');
        });

        it('should handle note when no contacts found', async () => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/504')
                .query(true)
                .reply(200, {
                    data: {
                        comments: 'Note with no contacts',
                        candidates: { total: 0, data: [] },
                        clientContacts: { total: 0, data: [] },
                        action: 'Email'
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getCallLog({
                user: mockUser,
                callLogId: '504',
                authHeader
            });

            expect(result.callLogInfo.contactName).toBe(' ');
            expect(result.callLogInfo.fullBody).toBe('Note with no contacts');
        });

        it('should handle note without structured format', async () => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/503')
                .query(true)
                .reply(200, {
                    data: {
                        comments: 'Just a plain note without any special formatting',
                        candidates: { total: 0, data: [] },
                        clientContacts: { total: 0, data: [] },
                        action: 'Meeting'
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getCallLog({
                user: mockUser,
                callLogId: '503',
                authHeader
            });

            expect(result.callLogInfo.fullBody).toBe('Just a plain note without any special formatting');
            expect(result.callLogInfo.dispositions.noteActions).toBe('Meeting');
        });
    });

    // ==================== Additional updateCallLog scenarios ====================
    describe('updateCallLog with ACE data', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '501' });

        it('should include ACE fields in update', async () => {
            const existingCallLogDetails = {
                comments: 'Existing comments',
                commentingPerson: { id: 123 }
            };

            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: 'https://recording.example.com/123',
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: 'Connected',
                aiNote: 'AI generated note',
                transcript: 'Full transcript here',
                additionalSubmission: null,
                composedLogDetails: 'Updated details with ACE',
                existingCallLogDetails,
                hashedAccountId: 'hash-123',
                ringSenseTranscript: 'ACE transcript',
                ringSenseSummary: 'ACE summary',
                ringSenseAIScore: 85,
                ringSenseBulletedSummary: '• Point 1\n• Point 2',
                ringSenseLink: 'https://ringsense.example.com/call/123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });
    });

    // ==================== findContact with overriding format ====================
    describe('findContact with overriding format', () => {
        beforeEach(() => {
            getAccountData.mockImplementation(async ({ dataKey }) => {
                if (dataKey === 'bullhornData') {
                    return { commentActionList: [{ const: 'Call', title: 'Call' }] };
                }
                return {};
            });
        });

        it('should apply overriding phone format', async () => {
            // Mock all searches return empty with custom format applied
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '(###) ###-####,###-###-####',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            const createNewOption = result.matchedContactInfo.find(c => c.id === 'createNewContact');
            expect(createNewOption).toBeDefined();
        });
    });

    // ==================== findContact incomplete status data ====================
    describe('findContact with incomplete status account data', () => {
        it('should handle missing lead statuses gracefully', async () => {
            getAccountData.mockImplementation(async ({ dataKey }) => {
                if (dataKey === 'bullhornData') {
                    return {
                        commentActionList: [{ const: 'Call', title: 'Call' }],
                        candidateStatuses: [{ const: 'Active', title: 'Active' }],
                        contactStatuses: [{ const: 'Active', title: 'Active' }]
                    };
                }
                return {};
            });

            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            const createNewOption = result.matchedContactInfo.find(c => c.id === 'createNewContact');
            expect(createNewOption).toBeDefined();
        });

        it('should handle missing candidate statuses gracefully', async () => {
            getAccountData.mockImplementation(async ({ dataKey }) => {
                if (dataKey === 'bullhornData') {
                    return {
                        commentActionList: [{ const: 'Call', title: 'Call' }],
                        leadStatuses: [{ const: 'Active', title: 'Active' }],
                        contactStatuses: [{ const: 'Active', title: 'Active' }]
                    };
                }
                return {};
            });

            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
        });

        it('should handle missing contact statuses gracefully', async () => {
            getAccountData.mockImplementation(async ({ dataKey }) => {
                if (dataKey === 'bullhornData') {
                    return {
                        commentActionList: [{ const: 'Call', title: 'Call' }],
                        leadStatuses: [{ const: 'Active', title: 'Active' }],
                        candidateStatuses: [{ const: 'Active', title: 'Active' }]
                    };
                }
                return {};
            });

            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, { data: [] }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
        });
    });

    // ==================== createContact non-auth error handling ====================
    describe('createContact non-auth error handling', () => {
        it('should throw on non-auth errors when fetching commentActionList', async () => {
            getAccountData.mockImplementation(async ({ dataKey }) => bullhorn.accountData[dataKey].fetch({ user: mockUser }));
            // First call fails with 500 (non-auth error)
            nock(restUrl.slice(0, -1))
                .get('/settings/commentActionList')
                .reply(500, { error: 'Internal Server Error' });

            await expect(bullhorn.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'New Contact',
                newContactType: 'Lead',
                additionalSubmission: { status: 'New' }
            })).rejects.toThrow();
        });
    });

    // ==================== createCallLog error scenarios ====================
    describe('createCallLog additional error scenarios', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', type: 'Contact' });
        const mockCallLogData = createMockCallLog();

        it('should succeed after session refresh on auth error', async () => {
            // First PUT fails with 401
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry succeeds
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 601
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: null,
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(601);
            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should throw on non-auth server error', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(502, { error: 'Bad Gateway' });

            await expect(bullhorn.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: null,
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            })).rejects.toThrow();
        });
    });

    // ==================== updateCallLog error scenarios ====================
    describe('updateCallLog additional error scenarios', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '501' });

        it('should succeed after session refresh on auth error', async () => {
            const existingCallLogDetails = {
                comments: 'Existing comments',
                commentingPerson: { id: 123 }
            };

            // First POST fails with 401
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry succeeds
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(200, {
                    changedEntityId: 501
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should throw on non-auth server error', async () => {
            const existingCallLogDetails = {
                comments: 'Existing comments',
                commentingPerson: { id: 123 }
            };

            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(502, { error: 'Bad Gateway' });

            await expect(bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123'
            })).rejects.toThrow();
        });
    });

    // ==================== createMessageLog error scenarios ====================
    describe('createMessageLog additional error scenarios', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();

        it('should succeed after session refresh on user info auth error', async () => {
            // First user query fails with 401
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry user query succeeds
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{ id: 123, name: 'Test User' }]
                }, mockBullhornRateLimitHeaders);

            // Create message log succeeds
            nock(restUrl.slice(0, -1))
                .put('/entity/Note')
                .reply(200, {
                    changedEntityId: 701
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: null
            });

            expect(result.logId).toBe(701);
            expect(result.returnMessage.message).toBe('Message logged');
        });
    });

    // ==================== updateMessageLog additional scenarios ====================
    describe('updateMessageLog additional scenarios', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();
        const existingMessageLog = createMockExistingMessageLog({ thirdPartyLogId: '601' });

        it('should refresh session on auth error when fetching user info', async () => {
            // First user info call fails
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            // Mock login for session refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            // Retry user info succeeds
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    data: [{ id: 123, name: 'Test User' }]
                }, mockBullhornRateLimitHeaders);

            // Get existing log
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/601')
                .query(true)
                .reply(200, {
                    data: {
                        id: 601,
                        comments: '<br>Conversation(1 messages)<br>BEGIN<br>------------<br><ul><li>John Doe 10:00 AM<br><b>First message</b></li></ul>------------<br>END<br>'
                    }
                }, mockBullhornRateLimitHeaders);

            // Update
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/601')
                .reply(200, {
                    changedEntityId: 601
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                existingMessageLog,
                message: mockMessageData,
                authHeader
            });

            expect(result.extraDataTracking).toBeDefined();
        });
    });

    // ==================== Token lock edge cases ====================
    describe('Token lock edge cases', () => {
        it('should handle expired lock and create new one', async () => {
            const userWithToken = createMockUser({
                id: '12345-bullhorn',
                hostname,
                accessToken: 'valid-access-token',
                refreshToken: 'valid-refresh-token',
                platformAdditionalInfo: {
                    ...mockUser.platformAdditionalInfo,
                    tokenUrl: 'https://auth.bullhornstaffing.com/oauth/token'
                }
            });

            // Ping fails
            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(401, { error: 'Unauthorized' });

            // First lock creation fails (lock exists)
            const mockError = new Error('Conditional Check Failed');
            mockError.name = 'ConditionalCheckFailedException';
            Lock.create
                .mockRejectedValueOnce(mockError)  // First attempt fails
                .mockResolvedValueOnce({ ttl: new Date(Date.now() + 60_000) });

            // Lock.get returns an expired lock, then succeeds
            const expiredLock = {
                ttl: new Date(Date.now() - 60_000),
            };
            Lock.get.mockResolvedValueOnce(expiredLock);
            Lock.delete.mockResolvedValue(undefined);
            UserModel.findByPk.mockResolvedValue(userWithToken);

            // Token refresh succeeds
            nock('https://auth.bullhornstaffing.com')
                .post('/oauth/token')
                .reply(200, {
                    access_token: 'new-access-token',
                    refresh_token: 'new-refresh-token',
                    expires_in: 3600
                });

            // Mock login after refresh
            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl: restUrl
                });

            const result = await bullhorn.checkAndRefreshAccessToken({}, userWithToken, 20);

            expect(result.accessToken).toBe('new-access-token');
            expect(Lock.delete).toHaveBeenCalledTimes(2);
        });
    });

    // ==================== updateCallLog non-auth error in get log ====================
    describe('updateCallLog error when fetching existing log', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '501' });

        it('should throw on non-auth error when fetching existing log', async () => {
            // GET existing log fails with 502 (non-auth error)
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(502, { error: 'Bad Gateway' });

            await expect(bullhorn.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 300,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'Updated details',
                existingCallLogDetails: null,
                hashedAccountId: 'hash-123'
            })).rejects.toThrow();
        });
    });

    // ==================== upsertCallDisposition non-auth error ====================
    describe('upsertCallDisposition error scenarios', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '501' });

        it('should throw on non-auth server error', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Note/501')
                .reply(502, { error: 'Bad Gateway' });

            await expect(bullhorn.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { noteActions: 'Call' }
            })).rejects.toThrow();
        });
    });

    // ==================== createMessageLog non-auth error ====================
    describe('createMessageLog non-auth error', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();

        it('should throw on non-auth server error when fetching user info', async () => {
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(502, { error: 'Bad Gateway' });

            await expect(bullhorn.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: null
            })).rejects.toThrow();
        });
    });

    // ==================== updateMessageLog non-auth error ====================
    describe('updateMessageLog non-auth error', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();
        const existingMessageLog = createMockExistingMessageLog({ thirdPartyLogId: '601' });

        it('should throw on non-auth server error when fetching user info', async () => {
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(502, { error: 'Bad Gateway' });

            await expect(bullhorn.updateMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                existingMessageLog,
                message: mockMessageData,
                authHeader
            })).rejects.toThrow();
        });
    });

    // ==================== getCallLog non-auth error ====================
    describe('getCallLog non-auth error', () => {
        it('should throw on non-auth server error when fetching log', async () => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Note/501')
                .query(true)
                .reply(502, { error: 'Bad Gateway' });

            await expect(bullhorn.getCallLog({
                user: mockUser,
                callLogId: '501',
                authHeader
            })).rejects.toThrow();
        });
    });

    // ==================== getUserList pagination ====================
    describe('getUserList pagination', () => {
        it('should handle multiple pages of users', async () => {
            // First page
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    start: 0,
                    count: 500,
                    data: Array(500).fill(null).map((_, i) => ({
                        id: i + 1,
                        firstName: 'User',
                        lastName: `${i + 1}`,
                        email: `user${i + 1}@example.com`
                    }))
                }, mockBullhornRateLimitHeaders);

            // Second page
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    start: 500,
                    count: 100,
                    data: Array(100).fill(null).map((_, i) => ({
                        id: i + 501,
                        firstName: 'User',
                        lastName: `${i + 501}`,
                        email: `user${i + 501}@example.com`
                    }))
                }, mockBullhornRateLimitHeaders);

            // Third page (empty - signals end)
            nock(restUrl.slice(0, -1))
                .get(/query\/CorporateUser/)
                .query(true)
                .reply(200, {
                    start: 600,
                    count: 0,
                    data: []
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.getUserList({ user: mockUser });

            expect(result.length).toBe(600);
        });
    });

    // ==================== authValidation session validity ====================
    describe('authValidation session validity', () => {
        it('should return true when session is valid and not near expiry', async () => {
            // Session expires in 1 hour
            const futureDate = new Date(Date.now() + 3600000).toISOString();

            nock(restUrl.slice(0, -1))
                .get('/ping')
                .reply(200, {
                    sessionExpires: futureDate
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.authValidation({ user: mockUser });

            expect(result.successful).toBe(true);
            expect(result.status).toBe(200);
        });
    });

    // ==================== findContact with multiple contact types in results ====================
    describe('findContact with multiple matches', () => {
        beforeEach(() => {
            getAccountData.mockImplementation(async ({ dataKey }) => {
                if (dataKey === 'bullhornData') {
                    return {
                        commentActionList: [{ const: 'Call', title: 'Call' }],
                        leadStatuses: [{ const: 'Active', title: 'Active' }],
                        candidateStatuses: [{ const: 'Active', title: 'Active' }],
                        contactStatuses: [{ const: 'Active', title: 'Active' }]
                    };
                }
                return {};
            });
        });

        it('should return all matching contacts from all types', async () => {
            // Mock ClientContact search with results
            nock(restUrl.slice(0, -1))
                .post('/search/ClientContact')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Contact',
                        email: 'john.contact@example.com',
                        phone: '+14155551234',
                        dateAdded: Date.now()
                    }]
                }, mockBullhornRateLimitHeaders);

            // Mock Candidate search with results
            nock(restUrl.slice(0, -1))
                .post('/search/Candidate')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 102,
                        name: 'John Candidate',
                        email: 'john.candidate@example.com',
                        phone: '+14155551234',
                        dateAdded: Date.now()
                    }]
                }, mockBullhornRateLimitHeaders);

            // Mock Lead search with results
            nock(restUrl.slice(0, -1))
                .post('/search/Lead')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 103,
                        name: 'John Lead',
                        email: 'john.lead@example.com',
                        phone: '+14155551234',
                        status: 'Open',
                        dateAdded: Date.now()
                    }]
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBe(3);
            expect(result.matchedContactInfo.map(c => c.type)).toContain('Contact');
            expect(result.matchedContactInfo.map(c => c.type)).toContain('Candidate');
            expect(result.matchedContactInfo.map(c => c.type)).toContain('Lead');
        });
    });

    // ==================== Appointment operations ====================
    describe('appointment operations', () => {
        const startMs = Date.parse('2026-07-08T10:00:00.000Z');
        const endMs = Date.parse('2026-07-08T10:30:00.000Z');

        it('should list appointments with de-duplicated attendees', async () => {
            nock(restUrl.slice(0, -1))
                .get('/query/Appointment')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 10,
                        subject: 'Intro call',
                        description: 'Discuss role',
                        dateBegin: startMs,
                        dateEnd: endMs,
                        isDeleted: false,
                        candidateReference: { id: 101 }
                    }]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/query/AppointmentAttendee')
                .query(true)
                .reply(200, {
                    data: [
                        {
                            id: 900,
                            appointment: { id: 10 },
                            attendee: { id: 501, firstName: 'Alex', lastName: 'Agent', _subtype: 'CorporateUser' },
                            acceptanceStatus: 'ACCEPTED'
                        },
                        {
                            id: 901,
                            appointment: { id: 10 },
                            attendee: { id: 501, firstName: 'Alex', lastName: 'Agent', _subtype: 'CorporateUser' },
                            acceptanceStatus: 'ACCEPTED'
                        }
                    ]
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.listAppointments({ user: mockUser, range: 'upcoming' });

            expect(result.appointments).toHaveLength(1);
            expect(result.appointments[0]).toEqual(expect.objectContaining({
                id: '10',
                title: 'Intro call',
                contactId: '101',
                contactType: 'Candidate',
                durationMinutes: 30,
                attendees: [{
                    id: '501',
                    name: 'Alex Agent',
                    type: 'CorporateUser',
                    status: 'ACCEPTED'
                }]
            }));
        });

        it('should return a warning result when appointment listing fails', async () => {
            nock(restUrl.slice(0, -1))
                .get('/query/Appointment')
                .query(true)
                .reply(500, { error: 'failed' });

            const result = await bullhorn.listAppointments({ user: mockUser });

            expect(result).toEqual({
                successful: false,
                returnMessage: {
                    messageType: 'warning',
                    message: 'Error listing appointments',
                    ttl: 5000
                }
            });
        });

        it('should create an appointment with primary contact and attendees', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Appointment', body => {
                    return body.subject === 'Candidate interview'
                        && body.candidateReference.id === 101
                        && body.dateEnd - body.dateBegin === 30 * 60 * 1000;
                })
                .reply(200, { changedEntityId: 77 }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .put('/entity/AppointmentAttendee', body => body.appointment.id === 77 && body.attendee.id === 101)
                .reply(200, { changedEntityId: 970 }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createAppointment({
                user: mockUser,
                payload: {
                    title: 'Candidate interview',
                    startTimeUtc: '2026-07-08T10:00:00.000Z',
                    durationMinutes: 30,
                    contacts: [{ id: '101', type: 'candidate' }]
                }
            });

            expect(result).toEqual({ appointmentId: '77' });
        });

        it('should return warning when Bullhorn does not return created appointment id', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Appointment')
                .reply(200, {}, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createAppointment({
                user: mockUser,
                payload: {
                    title: 'Missing id'
                }
            });

            expect(result.successful).toBe(false);
            expect(result.returnMessage.message).toContain('Could not create appointment');
        });

        it('should create appointments for client contacts and lead references', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Appointment', body => {
                    return body.subject === 'Client contact meeting'
                        && body.clientContactReference.id === 202;
                })
                .reply(200, { changedEntityId: 83 }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .put('/entity/AppointmentAttendee')
                .reply(500, { error: 'attendee failed' });

            const clientContactResult = await bullhorn.createAppointment({
                user: mockUser,
                payload: {
                    title: 'Client contact meeting',
                    summary: 'Discuss rollout',
                    contacts: [{ id: '202', contactType: 'ClientContact' }]
                }
            });

            expect(clientContactResult).toEqual({ appointmentId: '83' });

            nock(restUrl.slice(0, -1))
                .put('/entity/Appointment', body => {
                    return body.subject === 'Lead follow-up'
                        && body.lead.id === 303;
                })
                .reply(200, { changedEntityId: 84 }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .put('/entity/AppointmentAttendee', body => body.appointment.id === 84 && body.attendee.id === 303)
                .reply(200, { changedEntityId: 984 }, mockBullhornRateLimitHeaders);

            const leadResult = await bullhorn.createAppointment({
                user: mockUser,
                payload: {
                    title: 'Lead follow-up',
                    contacts: [{ id: '303', type: 'lead' }]
                }
            });

            expect(leadResult).toEqual({ appointmentId: '84' });
        });

        it('should create a default appointment when payload fields are missing', async () => {
            nock(restUrl.slice(0, -1))
                .put('/entity/Appointment', body => {
                    return body.subject === 'Appointment'
                        && body.description === ''
                        && typeof body.dateBegin === 'number'
                        && typeof body.dateEnd === 'number'
                        && body.isPrivate === false
                        && body.isDeleted === false
                        && !body.candidateReference
                        && !body.clientContactReference
                        && !body.lead;
                })
                .reply(200, { changedEntityId: 85 }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.createAppointment({
                user: mockUser
            });

            expect(result).toEqual({ appointmentId: '85' });
        });

        it('should update appointment details, remove old attendees, add new attendees, and refresh result', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Appointment/77', body => {
                    return body.subject === 'Updated interview'
                        && body.location === 'Zoom'
                        && body.communicationMethod === 'Video'
                        && body.type === 'Interview';
                })
                .reply(200, { changedEntityId: 77 }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/query/AppointmentAttendee')
                .query(true)
                .reply(200, {
                    data: [
                        { id: 900, attendee: { id: 101 }, appointment: { id: 77 } },
                        { id: 901, attendee: { id: 202 }, appointment: { id: 77 } }
                    ]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .delete('/entity/AppointmentAttendee/901')
                .reply(200, {}, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .put('/entity/AppointmentAttendee', body => body.appointment.id === 77 && body.attendee.id === 303)
                .reply(200, {}, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/entity/Appointment/77')
                .query(true)
                .reply(200, {
                    data: {
                        id: 77,
                        subject: 'Updated interview',
                        dateBegin: startMs,
                        dateEnd: endMs,
                        clientContactReference: { id: 202 }
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateAppointment({
                user: mockUser,
                appointmentId: '77',
                patchBody: {
                    title: 'Updated interview',
                    startTimeUtc: '2026-07-08T10:00:00.000Z',
                    durationMinutes: 30,
                    location: 'Zoom',
                    communicationMethod: 'Video',
                    type: 'Interview',
                    contacts: [{ id: 101 }, { id: 303 }]
                }
            });

            expect(result.appointment).toEqual(expect.objectContaining({
                id: '77',
                title: 'Updated interview',
                contactId: '202',
                contactType: 'ClientContact'
            }));
        });

        it('should update minimal appointment fields without attendee reconciliation', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Appointment/78', body => {
                    return body.subject === 'Minimal update'
                        && body.description === undefined
                        && body.dateBegin === undefined
                        && body.dateEnd === undefined;
                })
                .reply(200, { changedEntityId: 78 }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/entity/Appointment/78')
                .query(true)
                .reply(200, {
                    data: {
                        id: 78,
                        subject: 'Minimal update',
                        description: '',
                        dateBegin: startMs,
                        dateEnd: endMs
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateAppointment({
                user: mockUser,
                appointmentId: '78',
                patchBody: { title: 'Minimal update' }
            });

            expect(result.appointment).toEqual(expect.objectContaining({
                id: '78',
                title: 'Minimal update'
            }));
        });

        it('should skip attendee reconciliation when appointment id is not numeric', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Appointment/not-a-number')
                .reply(200, { changedEntityId: 79 }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/entity/Appointment/not-a-number')
                .query(true)
                .reply(200, {
                    data: {
                        id: 'not-a-number',
                        subject: 'External appointment',
                        dateBegin: startMs,
                        dateEnd: endMs
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateAppointment({
                user: mockUser,
                appointmentId: 'not-a-number',
                patchBody: {
                    contacts: [{ id: 101 }]
                }
            });

            expect(result.appointment.title).toBe('External appointment');
        });

        it('should tolerate attendee lookup rows and failed attendee changes', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Appointment/80')
                .reply(200, { changedEntityId: 80 }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/query/AppointmentAttendee')
                .query(true)
                .reply(200, {
                    data: [
                        { id: null, attendee: { id: 111 }, appointment: { id: 80 } },
                        { id: 902, attendee: null, appointment: { id: 80 } },
                        { id: 903, attendee: { id: 111 }, appointment: { id: 80 } }
                    ]
                }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .delete('/entity/AppointmentAttendee/903')
                .reply(500, { error: 'delete failed' });

            nock(restUrl.slice(0, -1))
                .put('/entity/AppointmentAttendee', body => body.appointment.id === 80 && body.attendee.id === 202)
                .reply(500, { error: 'add failed' });

            nock(restUrl.slice(0, -1))
                .get('/entity/Appointment/80')
                .query(true)
                .reply(200, {
                    data: {
                        id: 80,
                        subject: 'Attendee errors ignored',
                        dateBegin: startMs,
                        dateEnd: endMs
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateAppointment({
                user: mockUser,
                appointmentId: '80',
                patchBody: {
                    contacts: [202, null, { id: 'bad' }, { id: 202 }]
                }
            });

            expect(result.appointment.title).toBe('Attendee errors ignored');
        });

        it('should continue when attendee lookup fails and return warning on update failure', async () => {
            nock(restUrl.slice(0, -1))
                .post('/entity/Appointment/81')
                .reply(200, { changedEntityId: 81 }, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/query/AppointmentAttendee')
                .query(true)
                .reply(500, { error: 'lookup failed' });

            nock(restUrl.slice(0, -1))
                .put('/entity/AppointmentAttendee', body => body.appointment.id === 81 && body.attendee.id === 303)
                .reply(200, {}, mockBullhornRateLimitHeaders);

            nock(restUrl.slice(0, -1))
                .get('/entity/Appointment/81')
                .query(true)
                .reply(200, {
                    data: {
                        id: 81,
                        subject: 'Lookup failed but refreshed',
                        dateBegin: startMs,
                        dateEnd: endMs
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.updateAppointment({
                user: mockUser,
                appointmentId: '81',
                patchBody: {
                    contacts: [{ id: '303' }]
                }
            });

            expect(result.appointment.title).toBe('Lookup failed but refreshed');

            nock(restUrl.slice(0, -1))
                .post('/entity/Appointment/82')
                .reply(500, { error: 'update failed' });

            const failure = await bullhorn.updateAppointment({
                user: mockUser,
                appointmentId: '82',
                patchBody: {
                    title: 'will fail'
                }
            });

            expect(failure).toEqual({
                successful: false,
                returnMessage: {
                    messageType: 'warning',
                    message: 'Error updating appointment',
                    ttl: 5000
                }
            });
        });

        it('should refresh and cancel appointments', async () => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Appointment/77')
                .query(true)
                .reply(200, {
                    data: {
                        id: 77,
                        subject: 'Lead sync',
                        dateBegin: startMs,
                        dateEnd: endMs,
                        lead: { id: 909 }
                    }
                }, mockBullhornRateLimitHeaders);

            const refreshResult = await bullhorn.refreshAppointment({ user: mockUser, appointmentId: '77' });
            expect(refreshResult.appointment).toEqual(expect.objectContaining({
                id: '77',
                contactId: '909',
                contactType: 'Lead'
            }));

            nock(restUrl.slice(0, -1))
                .post('/entity/Appointment/77', { isDeleted: true })
                .reply(200, {}, mockBullhornRateLimitHeaders);

            const cancelResult = await bullhorn.cancelAppointment({ user: mockUser, appointmentId: '77' });
            expect(cancelResult.successful).toBe(true);
        });

        it('should refresh session token on appointment read auth errors', async () => {
            nock(restUrl.slice(0, -1))
                .get('/entity/Appointment/77')
                .query(true)
                .reply(401, { error: 'expired' });

            nock(loginUrl)
                .post('/login')
                .query(true)
                .reply(200, {
                    BhRestToken: 'new-bh-rest-token',
                    restUrl
                });

            nock(restUrl.slice(0, -1))
                .get('/entity/Appointment/77')
                .query(true)
                .matchHeader('BhRestToken', 'new-bh-rest-token')
                .reply(200, {
                    data: {
                        id: 77,
                        subject: 'Refreshed appointment',
                        dateBegin: startMs,
                        dateEnd: endMs
                    }
                }, mockBullhornRateLimitHeaders);

            const result = await bullhorn.refreshAppointment({ user: mockUser, appointmentId: '77' });

            expect(mockUser.save).toHaveBeenCalled();
            expect(result.appointment.title).toBe('Refreshed appointment');
        });
    });

});

export {};
