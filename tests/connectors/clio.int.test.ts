/* eslint-disable no-undef */
/**
 * Comprehensive integration tests for Clio connector
 * Tests all exported functions with success and error scenarios
 */

const nock = require('nock');
const moment = require('moment');
const clio = require('../../src/connectors/clio');
const { mockRateLimitHeaders, createMockUser, createMockContact, createMockCallLog, createMockMessage, createMockExistingCallLog, createMockExistingMessageLog } = require('../fixtures/connectorMocks');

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

const { UserModel } = require('@app-connect/core/models/userModel');
const { AdminConfigModel } = require('@app-connect/core/models/adminConfigModel');

describe('Clio Connector', () => {
    const apiUrl = 'https://app.clio.com';
    const hostname = 'app.clio.com';
    const authHeader = 'Bearer test-access-token';
    
    let mockUser;

    beforeEach(() => {
        nock.cleanAll();
        jest.clearAllMocks();
        
        process.env.CLIO_CLIENT_ID = 'test-client-id';
        process.env.CLIO_CLIENT_SECRET = 'test-client-secret';
        process.env.CLIO_REDIRECT_URI = 'https://example.com/callback';
        process.env.CLIO_ACCESS_TOKEN_URI = 'https://app.clio.com/oauth/token';
        process.env.CLIO_AU_CLIENT_ID = 'test-au-client-id';
        process.env.CLIO_AU_CLIENT_SECRET = 'test-au-client-secret';
        process.env.CLIO_AU_ACCESS_TOKEN_URI = 'https://au.app.clio.com/oauth/token';
        process.env.CLIO_EU_CLIENT_ID = 'test-eu-client-id';
        process.env.CLIO_EU_CLIENT_SECRET = 'test-eu-client-secret';
        process.env.CLIO_EU_ACCESS_TOKEN_URI = 'https://eu.app.clio.com/oauth/token';
        process.env.CLIO_CA_CLIENT_ID = 'test-ca-client-id';
        process.env.CLIO_CA_CLIENT_SECRET = 'test-ca-client-secret';
        process.env.CLIO_CA_ACCESS_TOKEN_URI = 'https://ca.app.clio.com/oauth/token';
        
        mockUser = createMockUser({
            id: '12345-clio',
            hostname,
            platform: 'clio',
            timezoneOffset: '-05:00',
            userSettings: {}
        });
    });

    afterEach(() => {
        nock.cleanAll();
    });

    // ==================== getAuthType ====================
    describe('getAuthType', () => {
        it('should return oauth', () => {
            expect(clio.getAuthType()).toBe('oauth');
        });
    });

    // ==================== getLogFormatType ====================
    describe('getLogFormatType', () => {
        it('should return PLAIN_TEXT format type', () => {
            const result = clio.getLogFormatType();
            expect(result).toBe('text/plain');
        });
    });

    // ==================== getOauthInfo ====================
    describe('getOauthInfo', () => {
        it('should return OAuth configuration for US region', async () => {
            const result = await clio.getOauthInfo({ hostname: 'app.clio.com' });

            expect(result.clientId).toBe('test-client-id');
            expect(result.clientSecret).toBe('test-client-secret');
            expect(result.redirectUri).toBe('https://ringcentral.github.io/ringcentral-embeddable/redirect.html');
            expect(result.accessTokenUri).toBe('https://app.clio.com/oauth/token');
        });

        it('should return OAuth configuration for AU region', async () => {
            const result = await clio.getOauthInfo({ hostname: 'au.app.clio.com' });

            expect(result.clientId).toBe('test-au-client-id');
            expect(result.clientSecret).toBe('test-au-client-secret');
            expect(result.accessTokenUri).toBe('https://au.app.clio.com/oauth/token');
        });

        it('should return OAuth configuration for EU region', async () => {
            const result = await clio.getOauthInfo({ hostname: 'eu.app.clio.com' });

            expect(result.clientId).toBe('test-eu-client-id');
            expect(result.clientSecret).toBe('test-eu-client-secret');
            expect(result.accessTokenUri).toBe('https://eu.app.clio.com/oauth/token');
        });

        it('should return OAuth configuration for CA region', async () => {
            const result = await clio.getOauthInfo({ hostname: 'ca.app.clio.com' });

            expect(result.clientId).toBe('test-ca-client-id');
            expect(result.clientSecret).toBe('test-ca-client-secret');
            expect(result.accessTokenUri).toBe('https://ca.app.clio.com/oauth/token');
        });
    });

    // ==================== getUserInfo ====================
    describe('getUserInfo', () => {
        it('should return user info on successful API call', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'id,name,time_zone' })
                .reply(200, {
                    data: {
                        id: 12345,
                        name: 'Test User',
                        time_zone: 'America/New_York'
                    }
                });

            const result = await clio.getUserInfo({ authHeader, hostname });

            expect(result.successful).toBe(true);
            expect(result.platformUserInfo.id).toBe('12345-clio');
            expect(result.platformUserInfo.name).toBe('Test User');
            expect(result.platformUserInfo.timezoneName).toBe('America/New_York');
            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should return error on API failure', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'id,name,time_zone' })
                .reply(401, { error: 'Unauthorized' });

            const result = await clio.getUserInfo({ authHeader, hostname });

            expect(result.successful).toBe(false);
            expect(result.returnMessage.messageType).toBe('warning');
        });
    });

    // ==================== unAuthorize ====================
    describe('unAuthorize', () => {
        it('should revoke tokens and clear user credentials', async () => {
            nock(apiUrl)
                .post('/oauth/deauthorize', 'token=test-access-token')
                .reply(200, {});

            const user = createMockUser({
                id: '12345-clio',
                hostname,
                accessToken: 'test-access-token',
                refreshToken: 'test-refresh-token'
            });

            const result = await clio.unAuthorize({ user });

            expect(result.returnMessage.messageType).toBe('success');
            expect(result.returnMessage.message).toBe('Logged out of Clio');
            expect(user.save).toHaveBeenCalled();
        });
    });

    // ==================== findContact ====================
    describe('findContact', () => {
        it('should return empty array for extension numbers', async () => {
            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '1234',
                overridingFormat: '',
                isExtension: 'true'
            });

            expect(result.successful).toBe(false);
            expect(result.matchedContactInfo).toEqual([]);
        });

        it('should find contacts by phone number', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        type: 'Person',
                        updated_at: '2024-01-15T10:00:00Z'
                    }]
                }, mockRateLimitHeaders);

            // Get matters for the contact
            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query(true)
                .reply(200, {
                    data: [
                        { id: 201, display_number: 'MAT-001', description: 'Test Matter', status: 'Open' }
                    ]
                }, mockRateLimitHeaders);

            // Get relationships for the contact
            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query(true)
                .reply(200, {
                    data: [{
                        matter: { id: 202, display_number: 'MAT-002', description: 'Related Matter', status: 'Open' }
                    }]
                }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBeGreaterThan(0);
            expect(result.matchedContactInfo[0].name).toBe('John Doe');
            expect(result.matchedContactInfo[0].additionalInfo).toBeDefined();
        });

        it('should include create new contact option', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            const createNewOption = result.matchedContactInfo.find(c => c.id === 'createNewContact');
            expect(createNewOption).toBeDefined();
            expect(createNewOption.isNewContact).toBe(true);
        });

        it('should handle Company type contacts', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 102,
                        name: 'Test Company',
                        type: 'Company',
                        updated_at: '2024-01-15T10:00:00Z'
                    }]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo[0].type).toBe('Company');
        });

        it('should filter out closed and pending matters from relationships', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        type: 'Person',
                        updated_at: '2024-01-15T10:00:00Z'
                    }]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query(true)
                .reply(200, {
                    data: [
                        { matter: { id: 201, status: 'Open' } },
                        { matter: { id: 202, status: 'Closed' } },
                        { matter: { id: 203, status: 'Pending' } }
                    ]
                }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
        });

        it('should include associated matters from paged relationship results', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        type: 'Person',
                        updated_at: '2024-01-15T10:00:00Z'
                    }]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query(true)
                .reply(200, {
                    data: [
                        { id: 201, display_number: 'MAT-001', description: 'Direct Matter', status: 'Open' }
                    ]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query({ contact_id: '101', fields: 'matter{id,display_number,description,status}' })
                .reply(200, {
                    data: [
                        { matter: { id: 202, display_number: 'MAT-002', description: 'First Related Matter', status: 'Open' } }
                    ],
                    meta: {
                        paging: {
                            next: `${apiUrl}/api/v4/relationships.json?contact_id=101&fields=matter{id,display_number,description,status}&page_token=next`
                        }
                    }
                }, mockRateLimitHeaders);

            const nextRelationshipPage = nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query({
                    contact_id: '101',
                    fields: 'matter{id,display_number,description,status}',
                    page_token: 'next'
                })
                .reply(200, {
                    data: [
                        { matter: { id: 203, display_number: 'MAT-003', description: 'Second Related Matter', status: 'Open' } }
                    ],
                    meta: {
                        paging: {}
                    }
                }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo[0].additionalInfo.matters).toEqual([
                { const: 201, title: 'MAT-001', description: 'Open - Direct Matter', status: 'Open' },
                { const: 202, title: 'MAT-002', description: 'Open - First Related Matter', status: 'Open' },
                { const: 203, title: 'MAT-003', description: 'Open - Second Related Matter', status: 'Open' }
            ]);
            expect(nextRelationshipPage.isDone()).toBe(true);
        });
    });

    // ==================== findContactWithName ====================
    describe('findContactWithName', () => {
        it('should find contacts by name', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query({ query: 'John Doe', fields: 'id,name,created_at,updated_at,primary_email_address,primary_phone_number' })
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        type: 'Person',
                        primary_email_address: 'john.doe@example.com',
                        primary_phone_number: '+14155551234',
                        updated_at: '2024-01-15T10:00:00Z'
                    }]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query({ client_id: '101', fields: 'id,display_number,description,status' })
                .reply(200, { data: [] }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query({ contact_id: '101', fields: 'matter{id,display_number,description,status}' })
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'John Doe'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBe(1);
            expect(result.matchedContactInfo[0].name).toBe('John Doe');
        });

        it('should return empty array when no contacts found', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query({ query: 'Nobody', fields: 'id,name,created_at,updated_at,primary_email_address,primary_phone_number' })
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'Nobody'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo).toEqual([]);
        });
    });

    // ==================== createContact ====================
    describe('createContact', () => {
        it('should create a new Person contact', async () => {
            nock(apiUrl)
                .post('/api/v4/contacts.json', body => 
                    body.data.name === 'John Doe' && 
                    body.data.type === 'Person' &&
                    body.data.phone_numbers[0].number === '+14155551234'
                )
                .reply(201, {
                    data: {
                        id: 102,
                        name: 'John Doe',
                        type: 'Person'
                    }
                }, mockRateLimitHeaders);

            const result = await clio.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'John Doe',
                newContactType: 'Person'
            });

            expect(result.contactInfo.id).toBe(102);
            expect(result.contactInfo.name).toBe('John Doe');
            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should create a new Company contact', async () => {
            nock(apiUrl)
                .post('/api/v4/contacts.json', body => 
                    body.data.name === 'Test Corp' && 
                    body.data.type === 'Company'
                )
                .reply(201, {
                    data: {
                        id: 103,
                        name: 'Test Corp',
                        type: 'Company'
                    }
                }, mockRateLimitHeaders);

            const result = await clio.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'Test Corp',
                newContactType: 'Company'
            });

            expect(result.contactInfo.id).toBe(103);
            expect(result.contactInfo.name).toBe('Test Corp');
        });

        it('should use Person type as default when type is empty', async () => {
            // When empty string is passed, the connector uses the default 'Person' type
            nock(apiUrl)
                .post('/api/v4/contacts.json', body => 
                    body.data.name === 'John Doe' && 
                    body.data.type === ''
                )
                .reply(201, {
                    data: {
                        id: 104,
                        name: 'John Doe',
                        type: 'Person'
                    }
                }, mockRateLimitHeaders);

            const result = await clio.createContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                newContactName: 'John Doe',
                newContactType: ''
            });

            expect(result.contactInfo.id).toBe(104);
        });
    });

    // ==================== getUserList ====================
    describe('getUserList', () => {
        it('should return list of enabled users', async () => {
            nock(apiUrl)
                .get('/api/v4/users.json')
                .query({ enabled: 'true', 'order': 'name(asc)', fields: 'id,name,email' })
                .reply(200, {
                    data: [
                        { id: 1, name: 'User One', first_name: 'User', last_name: 'One', email: 'user1@example.com' },
                        { id: 2, name: 'User Two', first_name: 'User', last_name: 'Two', email: 'user2@example.com' }
                    ]
                }, mockRateLimitHeaders);

            const result = await clio.getUserList({
                user: mockUser,
                authHeader
            });

            expect(result.length).toBe(2);
            expect(result[0].id).toBe(1);
            expect(result[0].name).toBe('User One');
            expect(result[1].id).toBe(2);
        });
    });

    // ==================== createCallLog ====================
    describe('createCallLog', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phone: '+14155551234', type: 'Person' });
        const mockCallLogData = createMockCallLog();

        it('should create a communication and activity', async () => {
            // Create communication
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, {
                    data: { id: 301 }
                }, mockRateLimitHeaders);

            // Create activity (always created after communication)
            nock(apiUrl)
                .post('/api/v4/activities.json')
                .reply(201, {
                    data: { id: 401 }
                }, mockRateLimitHeaders);

            const result = await clio.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: { matters: 201, nonBillable: false },
                aiNote: 'AI note',
                transcript: 'Transcript',
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(301);
            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should create call log without matter but still creates activity', async () => {
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, {
                    data: { id: 302 }
                }, mockRateLimitHeaders);

            // Activity is still created even without matter
            nock(apiUrl)
                .post('/api/v4/activities.json')
                .reply(201, {
                    data: { id: 402 }
                }, mockRateLimitHeaders);

            const result = await clio.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: { nonBillable: false },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(302);
        });

        it('should handle admin assigned user', async () => {
            UserModel.findByPk.mockResolvedValue({
                platformAdditionalInfo: { id: 999 }
            });

            nock(apiUrl)
                .post('/api/v4/communications.json', body => body.data.senders[0].id === 999)
                .reply(201, {
                    data: { id: 303 }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/activities.json')
                .reply(201, {
                    data: { id: 403 }
                }, mockRateLimitHeaders);

            const result = await clio.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserToken: 'valid-jwt-token',
                    nonBillable: false
                },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(303);
        });

        it('should use custom subject when provided', async () => {
            nock(apiUrl)
                .post('/api/v4/communications.json', body => body.data.subject === 'Custom Subject')
                .reply(201, {
                    data: { id: 304 }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/activities.json')
                .reply(201, {
                    data: { id: 404 }
                }, mockRateLimitHeaders);

            const callLogWithCustomSubject = { ...mockCallLogData, customSubject: 'Custom Subject' };

            const result = await clio.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: callLogWithCustomSubject,
                note: 'Test note',
                additionalSubmission: { nonBillable: false },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(304);
        });
    });

    // ==================== updateCallLog ====================
    describe('updateCallLog', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '301' });

        it('should update an existing communication', async () => {
            // First fetches existing log
            nock(apiUrl)
                .get('/api/v4/communications/301.json')
                .query({ fields: 'body,id' })
                .reply(200, {
                    data: { id: 301, body: 'Existing body' }
                }, mockRateLimitHeaders);

            // Then updates it
            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, {
                    data: { id: 301 }
                }, mockRateLimitHeaders);

            const result = await clio.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: 'https://recording.example.com/123',
                subject: 'Updated Subject',
                note: 'Updated note',
                startTime: Date.now(),
                duration: null,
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

        it('should update associated activity with new duration', async () => {
            // First fetches existing log
            nock(apiUrl)
                .get('/api/v4/communications/301.json')
                .query({ fields: 'body,id' })
                .reply(200, {
                    data: { id: 301, body: 'Existing body' }
                }, mockRateLimitHeaders);

            // Get existing timer
            nock(apiUrl)
                .get('/api/v4/activities')
                .query({ communication_id: '301', fields: 'quantity,id' })
                .reply(200, {
                    data: [{ id: 401, quantity: 300 }]
                }, mockRateLimitHeaders);

            // Update timer
            nock(apiUrl)
                .patch('/api/v4/activities/401.json')
                .reply(200, {
                    data: { id: 401 }
                }, mockRateLimitHeaders);

            // Update communication
            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, {
                    data: { id: 301 }
                }, mockRateLimitHeaders);

            const result = await clio.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: Date.now(),
                duration: 600,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'New details',
                existingCallLogDetails: null,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should use existing call log details when provided', async () => {
            const existingCallLogDetails = {
                id: 301,
                subject: 'Existing Subject',
                body: 'Existing body'
            };

            // Get existing timer (when duration is provided)
            nock(apiUrl)
                .get('/api/v4/activities')
                .query({ communication_id: '301', fields: 'quantity,id' })
                .reply(200, {
                    data: [{ id: 401, quantity: 300 }]
                }, mockRateLimitHeaders);

            // Update timer
            nock(apiUrl)
                .patch('/api/v4/activities/401.json')
                .reply(200, {
                    data: { id: 401 }
                }, mockRateLimitHeaders);

            // Update communication
            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, {
                    data: { id: 301 }
                }, mockRateLimitHeaders);

            const result = await clio.updateCallLog({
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

        it('should fetch existing log when details not provided', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/301.json')
                .query({ fields: 'body,id' })
                .reply(200, {
                    data: { id: 301, subject: 'Existing Subject', body: 'Existing body' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, {
                    data: { id: 301 }
                }, mockRateLimitHeaders);

            const result = await clio.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: null,
                duration: null,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: null,
                composedLogDetails: 'New details',
                existingCallLogDetails: null,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });
    });

    // ==================== upsertCallDisposition ====================
    describe('upsertCallDisposition', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '301' });

        function mockTimeEntryLookup(timeEntries) {
            return nock(apiUrl)
                .get('/api/v4/activities')
                .query({ communication_id: '301', fields: 'id' })
                .reply(200, { data: timeEntries }, mockRateLimitHeaders);
        }

        it('should update communication and its time entry with matter', async () => {
            const communicationScope = nock(apiUrl)
                .patch('/api/v4/communications/301.json', body => body.data.matter.id === 201)
                .reply(200, {
                    data: { id: 301 }
                }, mockRateLimitHeaders);
            mockTimeEntryLookup([{ id: 401 }]);
            let timeEntryBody;
            const timeEntryScope = nock(apiUrl)
                .patch('/api/v4/activities/401.json', body => {
                    timeEntryBody = body;
                    return true;
                })
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);

            const result = await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { matters: 201 }
            });

            expect(result.logId).toBe('301');
            expect(communicationScope.isDone()).toBe(true);
            expect(timeEntryScope.isDone()).toBe(true);
            expect(timeEntryBody).toEqual({ data: { matter: { id: 201 } } });
        });

        it('should update the time entry billable status of a call logged without it', async () => {
            // A call server-side logging logged before the agent submitted the wrap-up form
            mockTimeEntryLookup([{ id: 401 }]);
            let timeEntryBody;
            nock(apiUrl)
                .patch('/api/v4/activities/401.json', body => {
                    timeEntryBody = body;
                    return true;
                })
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);

            const result = await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { billableStatus: 'billable', note: '' }
            });

            expect(result.logId).toBe('301');
            expect(timeEntryBody).toEqual({ data: { non_billable: false } });
            expect(result.extraDataTracking).toEqual({
                ratelimitRemaining: mockRateLimitHeaders['x-ratelimit-remaining'],
                ratelimitAmount: mockRateLimitHeaders['x-ratelimit-limit'],
                ratelimitReset: mockRateLimitHeaders['x-ratelimit-reset']
            });
        });

        it('should prefer an explicit nonBillable over billableStatus', async () => {
            mockTimeEntryLookup([{ id: 401 }]);
            let timeEntryBody;
            nock(apiUrl)
                .patch('/api/v4/activities/401.json', body => {
                    timeEntryBody = body;
                    return true;
                })
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);

            await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { nonBillable: true, billableStatus: 'billable' }
            });

            expect(timeEntryBody).toEqual({ data: { non_billable: true } });
        });

        it('should update the matter and billable status together', async () => {
            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, { data: { id: 301 } }, mockRateLimitHeaders);
            mockTimeEntryLookup([{ id: 401 }]);
            let timeEntryBody;
            nock(apiUrl)
                .patch('/api/v4/activities/401.json', body => {
                    timeEntryBody = body;
                    return true;
                })
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);

            const result = await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { matters: 201, billableStatus: 'non-billable' }
            });

            expect(result.logId).toBe('301');
            expect(timeEntryBody).toEqual({ data: { matter: { id: 201 }, non_billable: true } });
        });

        it('should still report the matter update when the call has no time entry', async () => {
            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, { data: { id: 301 } }, mockRateLimitHeaders);
            mockTimeEntryLookup([]);

            const result = await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { matters: 201, billableStatus: 'billable' }
            });

            expect(result.logId).toBe('301');
        });

        it('should return null logId when only a billable status is given and the call has no time entry', async () => {
            mockTimeEntryLookup([]);

            const result = await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { billableStatus: 'billable' }
            });

            expect(result.logId).toBeNull();
        });

        it('should leave time entries alone when they are turned off', async () => {
            const userWithoutTimeEntries = createMockUser({
                ...mockUser,
                userSettings: { clioTimeEntriesEnabled: { value: false } }
            });
            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, { data: { id: 301 } }, mockRateLimitHeaders);

            const matterResult = await clio.upsertCallDisposition({
                user: userWithoutTimeEntries,
                existingCallLog,
                authHeader,
                dispositions: { matters: 201, billableStatus: 'billable' }
            });
            const billableOnlyResult = await clio.upsertCallDisposition({
                user: userWithoutTimeEntries,
                existingCallLog,
                authHeader,
                dispositions: { billableStatus: 'billable' }
            });

            expect(matterResult.logId).toBe('301');
            expect(billableOnlyResult.logId).toBeNull();
            expect(nock.pendingMocks()).toEqual([]);
        });

        it('should use the communication id of a stored log id with a decimal suffix', async () => {
            mockTimeEntryLookup([{ id: 401 }]);
            nock(apiUrl)
                .patch('/api/v4/activities/401.json')
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);

            const result = await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog: createMockExistingCallLog({ thirdPartyLogId: '301.0' }),
                authHeader,
                dispositions: { billableStatus: 'billable' }
            });

            expect(result.logId).toBe('301');
        });

        it('should return null logId when no dispositions provided', async () => {
            const result = await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: {}
            });

            expect(result.logId).toBeNull();
        });

        it('should return null logId when the dispositions only carry a note', async () => {
            const result = await clio.upsertCallDisposition({
                user: mockUser,
                existingCallLog,
                authHeader,
                dispositions: { note: 'Wrap-up note' }
            });

            expect(result.logId).toBeNull();
        });
    });

    // ==================== getCallLog ====================
    describe('getCallLog', () => {
        it('should retrieve call log details', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/301.json')
                .query({ fields: 'subject,body,matter,senders,receivers,id' })
                .reply(200, {
                    data: {
                        id: 301,
                        subject: 'Test Call',
                        body: '- Agent notes: Test note\n- Duration: 5 minutes',
                        matter: { id: 201 },
                        senders: [{ id: 101, type: 'Person' }],
                        receivers: [{ id: 12345, type: 'User' }]
                    }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/contacts/101.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'John Doe' }
                }, mockRateLimitHeaders);

            const result = await clio.getCallLog({
                user: mockUser,
                callLogId: '301',
                authHeader
            });

            expect(result.callLogInfo.subject).toBe('Test Call');
            expect(result.callLogInfo.note).toBe('Test note');
            expect(result.callLogInfo.contactName).toBe('John Doe');
            expect(result.callLogInfo.dispositions.matters).toBe(201);
        });

        it('should handle when sender is User type', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/301.json')
                .query({ fields: 'subject,body,matter,senders,receivers,id' })
                .reply(200, {
                    data: {
                        id: 301,
                        subject: 'Test Call',
                        body: 'Simple note',
                        matter: null,
                        senders: [{ id: 12345, type: 'User' }],
                        receivers: [{ id: 101, type: 'Person' }]
                    }
                }, mockRateLimitHeaders);

            // When sender is User, it fetches the receiver (Person type)
            nock(apiUrl)
                .get('/api/v4/contacts/101.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'John Doe' }
                }, mockRateLimitHeaders);

            const result = await clio.getCallLog({
                user: mockUser,
                callLogId: '301',
                authHeader
            });

            expect(result.callLogInfo.subject).toBe('Test Call');
            expect(result.callLogInfo.contactName).toBe('John Doe');
        });

        describe('when Clio no longer lists a contact on the communication', () => {
            const communicationQuery = { fields: 'subject,body,matter,senders,receivers,id' };
            const communicationWithoutContact = {
                data: {
                    id: 301,
                    subject: 'Test Call',
                    body: '- Agent notes: Test note\n- Duration: 5 minutes',
                    matter: { id: 201 },
                    // Outbound call: firm user as sender, contact removed from receivers.
                    // This used to throw "Cannot read properties of undefined (reading 'id')".
                    senders: [{ id: 12345, type: 'User' }],
                    receivers: []
                }
            };

            it('should return the log without a contact name when there is no stored contact', async () => {
                const communicationScope = nock(apiUrl)
                    .get('/api/v4/communications/301.json')
                    .query(communicationQuery)
                    .reply(200, communicationWithoutContact, mockRateLimitHeaders);

                const result = await clio.getCallLog({
                    user: mockUser,
                    callLogId: '301',
                    authHeader
                });

                // No contact request is registered, so any attempt to fetch one fails the test.
                expect(communicationScope.isDone()).toBe(true);
                expect(result.callLogInfo.subject).toBe('Test Call');
                expect(result.callLogInfo.note).toBe('Test note');
                expect(result.callLogInfo.contactName).toBeNull();
                expect(result.callLogInfo.dispositions.matters).toBe(201);
                expect(result.extraDataTracking.ratelimitRemaining).toBe(mockRateLimitHeaders['x-ratelimit-remaining']);
            });

            it('should fall back to the contact stored when the call was logged', async () => {
                nock(apiUrl)
                    .get('/api/v4/communications/301.json')
                    .query(communicationQuery)
                    .reply(200, communicationWithoutContact, mockRateLimitHeaders);
                const contactScope = nock(apiUrl)
                    .get('/api/v4/contacts/101.json')
                    .query({ fields: 'name' })
                    .reply(200, { data: { name: 'John Doe' } }, mockRateLimitHeaders);

                const result = await clio.getCallLog({
                    user: mockUser,
                    callLogId: '301',
                    contactId: '101',
                    authHeader
                });

                expect(contactScope.isDone()).toBe(true);
                expect(result.callLogInfo.contactName).toBe('John Doe');
            });

            it('should return the log without a contact name when the stored contact was deleted', async () => {
                nock(apiUrl)
                    .get('/api/v4/communications/301.json')
                    .query(communicationQuery)
                    .reply(200, communicationWithoutContact, mockRateLimitHeaders);
                nock(apiUrl)
                    .get('/api/v4/contacts/101.json')
                    .query({ fields: 'name' })
                    .reply(404, { error: { type: 'RecordNotFound' } });

                const result = await clio.getCallLog({
                    user: mockUser,
                    callLogId: '301',
                    contactId: '101',
                    authHeader
                });

                expect(result.callLogInfo.subject).toBe('Test Call');
                expect(result.callLogInfo.contactName).toBeNull();
            });

            it('should still surface contact lookup failures other than not found', async () => {
                nock(apiUrl)
                    .get('/api/v4/communications/301.json')
                    .query(communicationQuery)
                    .reply(200, communicationWithoutContact, mockRateLimitHeaders);
                nock(apiUrl)
                    .get('/api/v4/contacts/101.json')
                    .query({ fields: 'name' })
                    .reply(500, { error: 'server error' });

                await expect(clio.getCallLog({
                    user: mockUser,
                    callLogId: '301',
                    contactId: '101',
                    authHeader
                })).rejects.toMatchObject({ response: { status: 500 } });
            });

            it('should prefer the contact on the communication over the stored contact', async () => {
                nock(apiUrl)
                    .get('/api/v4/communications/301.json')
                    .query(communicationQuery)
                    .reply(200, {
                        data: {
                            ...communicationWithoutContact.data,
                            receivers: [{ id: 101, type: 'Person' }]
                        }
                    }, mockRateLimitHeaders);
                nock(apiUrl)
                    .get('/api/v4/contacts/101.json')
                    .query({ fields: 'name' })
                    .reply(200, { data: { name: 'John Doe' } }, mockRateLimitHeaders);

                const result = await clio.getCallLog({
                    user: mockUser,
                    callLogId: '301',
                    contactId: '999',
                    authHeader
                });

                expect(result.callLogInfo.contactName).toBe('John Doe');
            });

            it('should not throw when senders and receivers are missing entirely', async () => {
                nock(apiUrl)
                    .get('/api/v4/communications/301.json')
                    .query(communicationQuery)
                    .reply(200, {
                        data: { id: 301, subject: 'Test Call', body: 'Simple note', matter: null }
                    }, mockRateLimitHeaders);

                const result = await clio.getCallLog({
                    user: mockUser,
                    callLogId: '301',
                    authHeader
                });

                expect(result.callLogInfo.contactName).toBeNull();
                expect(result.callLogInfo.dispositions.matters).toBeUndefined();
            });
        });

        it('should not throw when the communication body is empty', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/301.json')
                .query({ fields: 'subject,body,matter,senders,receivers,id' })
                .reply(200, {
                    data: {
                        id: 301,
                        subject: 'Test Call',
                        body: null,
                        matter: null,
                        senders: [{ id: 12345, type: 'User' }],
                        receivers: [{ id: 101, type: 'Person' }]
                    }
                }, mockRateLimitHeaders);
            nock(apiUrl)
                .get('/api/v4/contacts/101.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'John Doe' } }, mockRateLimitHeaders);

            const result = await clio.getCallLog({
                user: mockUser,
                callLogId: '301',
                authHeader
            });

            expect(result.callLogInfo.note).toBeUndefined();
            expect(result.callLogInfo.contactName).toBe('John Doe');
        });

        it('should use a Company sender as the contact instead of the receiving user', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/301.json')
                .query({ fields: 'subject,body,matter,senders,receivers,id' })
                .reply(200, {
                    data: {
                        id: 301,
                        subject: 'Test Call',
                        body: 'Simple note',
                        matter: null,
                        senders: [{ id: 102, type: 'Company' }],
                        receivers: [{ id: 12345, type: 'User' }]
                    }
                }, mockRateLimitHeaders);
            nock(apiUrl)
                .get('/api/v4/contacts/102.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Acme Inc' } }, mockRateLimitHeaders);

            const result = await clio.getCallLog({
                user: mockUser,
                callLogId: '301',
                authHeader
            });

            expect(result.callLogInfo.contactName).toBe('Acme Inc');
        });
    });

    // ==================== createMessageLog ====================
    describe('createMessageLog', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234', type: 'Person' });
        const mockMessageData = createMockMessage();

        it('should create an SMS message log', async () => {
            // First fetches user info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, {
                    data: { id: 401 }
                }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { matters: 201 },
                recordingLink: null,
                faxDocLink: null
            });

            expect(result.logId).toBe(401);
            expect(result.returnMessage.message).toBe('Message logged');
        });

        it('should create SMS time entry with default minimum duration and matter', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, {
                    data: { id: 405 }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/activities.json', body => {
                    return body.data.quantity === 30
                        && body.data.non_billable === true
                        && body.data.communication.id === 405
                        && body.data.matter.id === 201;
                })
                .reply(201, {
                    data: { id: 505 }
                }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: {
                    ...mockUser,
                    userSettings: {
                        smsTimeTrackingEnabled: { value: true },
                        smsTimeTrackingDefaultBillable: { value: 'non-billable' }
                    }
                },
                contactInfo: mockContact,
                authHeader,
                message: createMockMessage({
                    direction: 'Outbound',
                    typingDurationMs: 1000
                }),
                additionalSubmission: { matters: 201 },
                recordingLink: null,
                faxDocLink: null
            });

            expect(result.logId).toBe(405);
        });

        it('should not create a time entry for shared SMS content without messages', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);
            nock(apiUrl)
                .post('/api/v4/communications.json', body => body.data.subject === 'Shared conversation')
                .reply(201, { data: { id: 408 } }, mockRateLimitHeaders);
            const timeEntryScope = nock(apiUrl)
                .post('/api/v4/activities.json')
                .reply(201, { data: { id: 508 } }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: {
                    ...mockUser,
                    userSettings: { smsTimeTrackingEnabled: { value: true } }
                },
                contactInfo: mockContact,
                authHeader,
                sharedSMSLogContent: {
                    subject: 'Shared conversation',
                    body: 'Conversation summary',
                    conversationCreatedDate: '2026-09-23T10:00:00Z'
                },
                additionalSubmission: {}
            });

            expect(result.logId).toBe(408);
            expect(timeEntryScope.isDone()).toBe(false);
            nock.cleanAll();
        });

        it('should create one cumulative time entry for selected outbound messages', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, {
                    data: { id: 407 }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/activities.json', body => {
                    return body.data.quantity === 36
                        && body.data.communication.id === 407
                        && body.data.note.includes('2 selected SMS messages');
                })
                .once()
                .reply(201, {
                    data: { id: 507 }
                }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: {
                    ...mockUser,
                    userSettings: {
                        smsTimeTrackingEnabled: { value: true },
                        smsTimeTrackingMinimumDuration: { value: '5' }
                    }
                },
                contactInfo: mockContact,
                authHeader,
                messages: [
                    createMockMessage({
                        id: 'selected-1',
                        direction: 'Outbound',
                        creationTime: '2026-09-23T10:00:00Z',
                        typingDurationMs: 12000
                    }),
                    createMockMessage({
                        id: 'selected-2',
                        direction: 'Inbound',
                        creationTime: '2026-09-23T10:01:00Z',
                        typingDurationMs: 50000
                    }),
                    createMockMessage({
                        id: 'selected-3',
                        direction: 'Outbound',
                        creationTime: '2026-09-23T10:02:00Z',
                        typingDurationMs: 24000
                    })
                ],
                sharedSMSLogContent: {
                    subject: 'Selected SMS messages',
                    body: 'Selected message transcript',
                    conversationCreatedDate: '2026-09-23T10:00:00Z'
                },
                additionalSubmission: { matters: 201 }
            });

            expect(result.logId).toBe(407);
        });

        it('should keep message logging successful when SMS time entry creation fails', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, {
                    data: { id: 406 }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/activities.json', body => {
                    return body.data.quantity === 12
                        && body.data.non_billable === false
                        && !body.data.matter;
                })
                .reply(500, {
                    error: 'time entry failed'
                });

            const result = await clio.createMessageLog({
                user: {
                    ...mockUser,
                    userSettings: {
                        smsTimeTrackingEnabled: { value: true },
                        smsTimeTrackingMinimumDuration: { value: '5' }
                    }
                },
                contactInfo: mockContact,
                authHeader,
                message: createMockMessage({
                    direction: 'Outbound',
                    typingDurationMs: 12000
                }),
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: null
            });

            expect(result).toMatchObject({
                logId: 406,
                returnMessage: {
                    messageType: 'success'
                }
            });
        });

        it('should create a voicemail message log', async () => {
            // First fetches user info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            // Create communication
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, {
                    data: { id: 402 }
                }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { matters: 201 },
                recordingLink: 'https://recording.example.com/voicemail.mp3',
                faxDocLink: null
            });

            expect(result.logId).toBe(402);
        });

        it('should create message log without matter', async () => {
            // First fetches user info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, {
                    data: { id: 404 }
                }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: null
            });

            expect(result.logId).toBe(404);
        });
    });

    // ==================== Message Log Format Tests ====================
    describe('createMessageLog format', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234', type: 'Person' });
        const mockMessageData = createMockMessage();

        it('should format SMS message log with plain text (no HTML tags)', async () => {
            let capturedBody;
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(201, {
                    data: { id: 501 }
                }, mockRateLimitHeaders);

            await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { matters: 201 },
                recordingLink: null,
                faxDocLink: null
            });

            // Verify plain text format (no HTML tags)
            expect(capturedBody.data.body).not.toContain('<br>');
            expect(capturedBody.data.body).not.toContain('<b>');
            expect(capturedBody.data.body).not.toContain('<ul>');
            expect(capturedBody.data.body).not.toContain('<li>');
            expect(capturedBody.data.body).toContain('Conversation summary');
            expect(capturedBody.data.body).toContain('Participants');
            expect(capturedBody.data.body).toContain('RingCentral App Connect');
        });

        it('should format Voicemail message log with plain text (no HTML tags)', async () => {
            let capturedBody;
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(201, {
                    data: { id: 502 }
                }, mockRateLimitHeaders);

            await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { matters: 201 },
                recordingLink: 'https://recording.example.com/voicemail.mp3',
                faxDocLink: null
            });

            // Verify plain text format (no HTML tags)
            expect(capturedBody.data.body).not.toContain('<br>');
            expect(capturedBody.data.body).not.toContain('<b>');
            expect(capturedBody.data.body).toContain('Voicemail recording link');
            expect(capturedBody.data.body).toContain('https://recording.example.com/voicemail.mp3');
            expect(capturedBody.data.body).toContain('RingCentral App Connect');
        });

        it('should format Fax message log with plain text (no HTML tags)', async () => {
            let capturedBody;
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json', body => {
                    capturedBody = body;
                    return true;
                })
                .reply(201, {
                    data: { id: 503 }
                }, mockRateLimitHeaders);

            await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { matters: 201 },
                recordingLink: null,
                faxDocLink: 'https://fax.example.com/document.pdf'
            });

            // Verify plain text format (no HTML tags)
            expect(capturedBody.data.body).not.toContain('<br>');
            expect(capturedBody.data.body).not.toContain('<b>');
            expect(capturedBody.data.body).toContain('Fax document link');
            expect(capturedBody.data.body).toContain('https://fax.example.com/document.pdf');
            expect(capturedBody.data.body).toContain('RingCentral App Connect');
        });
    });

    // ==================== Message Log Date Format ====================
    describe('message log date format', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234', type: 'Person' });
        const creationTime = '2024-01-15T14:30:45.000Z';
        const mockMessageData = createMockMessage({ creationTime, messageStatus: 'Received', faxPageCount: 3 });
        const configuredSettings = { messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss' } };
        const faxLinks = {
            faxDocLink: 'https://fax.example.com/view/document.pdf',
            faxDownloadLink: 'https://fax.example.com/document.pdf'
        };

        function mockWhoAmI() {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);
        }

        function mockTimeEntry(captured) {
            nock(apiUrl)
                .post('/api/v4/activities.json', body => {
                    captured.timeEntry = body.data;
                    return true;
                })
                .reply(201, { data: { id: 901 } }, mockRateLimitHeaders);
        }

        async function createLogAndCapture({ userSettings, message = mockMessageData, recordingLink = null, faxDocLink = null, faxDownloadLink = null }) {
            const captured = { communication: null, timeEntry: null };
            mockWhoAmI();
            nock(apiUrl)
                .post('/api/v4/communications.json', body => {
                    captured.communication = body.data;
                    return true;
                })
                .reply(201, { data: { id: 701 } }, mockRateLimitHeaders);
            mockTimeEntry(captured);

            await clio.createMessageLog({
                user: { ...mockUser, timezoneOffset: 0, userSettings },
                contactInfo: mockContact,
                authHeader,
                message,
                additionalSubmission: { matters: 201 },
                recordingLink,
                faxDocLink,
                faxDownloadLink
            });
            return captured;
        }

        async function updateLogAndCapture({ userSettings, message }) {
            const captured = { communication: null, timeEntry: null };
            nock(apiUrl)
                .get('/api/v4/communications/401.json')
                .query({ fields: 'body' })
                .reply(200, {
                    data: {
                        id: 401,
                        body: '\nConversation(1 messages)\nBEGIN\n------------\nFirst message\n------------\nEND\n'
                    }
                }, mockRateLimitHeaders);
            mockWhoAmI();
            nock(apiUrl)
                .patch('/api/v4/communications/401.json', body => {
                    captured.communication = body.data;
                    return true;
                })
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);
            mockTimeEntry(captured);

            await clio.updateMessageLog({
                user: { ...mockUser, timezoneOffset: 0, userSettings },
                contactInfo: mockContact,
                existingMessageLog: createMockExistingMessageLog({ thirdPartyLogId: '401' }),
                message,
                authHeader,
                additionalSubmission: { matters: 201 }
            });
            return captured;
        }

        it('should use the configured date and time formats for an SMS log', async () => {
            const { communication } = await createLogAndCapture({ userSettings: configuredSettings });

            expect(communication.subject).toBe('SMS conversation with John Doe - 15/01/2024');
            expect(communication.body).toContain('\nConversation summary\n15/01/2024\n');
            expect(communication.body).not.toContain('Monday, January 15, 2024');
            expect(communication.body).toContain('John Doe (+14155551234) 14:30:45\nTest message content\n');
        });

        it('should use the configured date format in the Voicemail subject', async () => {
            const { communication } = await createLogAndCapture({
                userSettings: configuredSettings,
                recordingLink: 'https://recording.example.com/voicemail.mp3'
            });

            expect(communication.subject).toBe('Voicemail left by John Doe - 15/01/2024');
        });

        it('should use the configured date format in the Fax subject after uploading the fax to Clio', async () => {
            let documentBody;
            nock('https://fax.example.com')
                .get('/document.pdf')
                .reply(200, Buffer.from('fake-pdf-data'));
            nock(apiUrl)
                .post(/\/api\/v4\/documents/, body => {
                    documentBody = body.data;
                    return true;
                })
                .reply(200, {
                    data: {
                        id: 503,
                        latest_document_version: {
                            uuid: 'fax-uuid-123',
                            put_url: 'https://upload.clio.com/fax-upload',
                            put_headers: [{ name: 'Content-Type', value: 'application/pdf' }]
                        }
                    }
                }, mockRateLimitHeaders);
            nock('https://upload.clio.com')
                .put('/fax-upload')
                .reply(200);
            nock(apiUrl)
                .patch(/\/api\/v4\/documents\/503/)
                .reply(200, {
                    data: {
                        id: 503,
                        latest_document_version: { fully_uploaded: true }
                    }
                }, mockRateLimitHeaders);

            const { communication } = await createLogAndCapture({ userSettings: configuredSettings, ...faxLinks });

            // uploadFaxToClio formats the subject date without the user timezone offset
            expect(communication.subject).toBe(`Fax document sent from John Doe - ${moment(creationTime).format('DD/MM/YYYY')}`);
            expect(communication.body).toContain('Fax uploaded to Clio successfully.');
            // The Clio document name and received_at keep their existing formats
            expect(documentBody.name).toBe(`Inbound Fax - John Doe - ${moment(creationTime).format('MM/DD/YYYY')}.pdf`);
            expect(documentBody.received_at).toBe(creationTime);
        });

        it('should use the configured date format in the fallback Fax subject when the upload fails', async () => {
            nock('https://fax.example.com')
                .get('/document.pdf')
                .replyWithError('Network error');

            const { communication } = await createLogAndCapture({ userSettings: configuredSettings, ...faxLinks });

            expect(communication.subject).toBe('Fax document sent from John Doe - 15/01/2024');
            expect(communication.body).toContain('Fax failed to be uploaded to Clio.');
        });

        it.each([
            ['no messageLogDateFormat setting', {}],
            ['the default option', { messageLogDateFormat: { value: 'default' } }],
            ['an unsupported value', { messageLogDateFormat: { value: 'YYYY' } }]
        ])('should use the default SMS date format with %s', async (_label, userSettings) => {
            const { communication } = await createLogAndCapture({ userSettings });

            expect(communication.subject).toBe('SMS conversation with John Doe - 2024-01-15');
            expect(communication.body).toContain('\nConversation summary\n2024-01-15\n');
            expect(communication.body).toContain('John Doe (+14155551234) 02:30:45 PM\n');
        });

        it('should keep the structured received_at unchanged when a format is configured', async () => {
            const { communication } = await createLogAndCapture({ userSettings: configuredSettings });

            expect(communication.received_at).toBe(creationTime);
        });

        it.each([
            ['the configured format', configuredSettings, 'sent on 15/01/2024 at 14:30:45'],
            ['no messageLogDateFormat setting', {}, 'sent on 2024-01-15 at 02:30:45 PM']
        ])('should format the SMS time entry note with %s when creating a log', async (_label, settings, expectedSentOn) => {
            const { timeEntry } = await createLogAndCapture({
                userSettings: { ...settings, smsTimeTrackingEnabled: { value: true } },
                message: { ...mockMessageData, direction: 'Outbound' }
            });

            expect(timeEntry.note).toBe(`SMS message with John Doe ${expectedSentOn}`);
            expect(timeEntry.date).toBe(moment(creationTime).format('YYYY-MM-DD'));
        });

        it.each([
            ['the configured format', configuredSettings, '14:30:45'],
            ['the default option', { messageLogDateFormat: { value: 'default' } }, '02:30:45 PM']
        ])('should format the appended updateMessageLog line with %s', async (_label, userSettings, expectedTime) => {
            const { communication } = await updateLogAndCapture({
                userSettings,
                message: { ...mockMessageData, subject: 'Second message' }
            });

            expect(communication.body).toContain(`John Doe (+14155551234) ${expectedTime}\nSecond message\n\n------------\nEND`);
            expect(communication.body).toContain('Conversation(2 messages)');
        });

        it.each([
            ['the configured format', configuredSettings, 'sent on 15/01/2024 at 14:30:45'],
            ['no messageLogDateFormat setting', {}, 'sent on 2024-01-15 at 02:30:45 PM']
        ])('should format the SMS time entry note with %s when updating a log', async (_label, settings, expectedSentOn) => {
            const { timeEntry } = await updateLogAndCapture({
                userSettings: { ...settings, smsTimeTrackingEnabled: { value: true } },
                message: { ...mockMessageData, direction: 'Outbound', subject: 'Reply' }
            });

            expect(timeEntry.note).toBe(`SMS message with John Doe ${expectedSentOn}`);
            expect(timeEntry.date).toBe(moment(creationTime).format('YYYY-MM-DD'));
        });
    });

    // ==================== updateMessageLog ====================
    describe('updateMessageLog', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();
        const existingMessageLog = createMockExistingMessageLog({ thirdPartyLogId: '401' });

        it('should update an existing message log', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/401.json')
                .query({ fields: 'body' })
                .reply(200, {
                    data: {
                        id: 401,
                        subject: 'SMS',
                        body: '\nConversation(1 messages)\nBEGIN\n------------\nFirst message\n------------\nEND\n'
                    }
                }, mockRateLimitHeaders);

            // Fetches user info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, {
                    data: { name: 'Test User' }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .patch('/api/v4/communications/401.json')
                .reply(200, {
                    data: { id: 401 }
                }, mockRateLimitHeaders);

            await clio.updateMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                existingMessageLog,
                message: { ...mockMessageData, subject: 'Second message' },
                authHeader
            });

            // No return value to check, but no error means success
        });

        it('should add an SMS time entry to the existing communication for an outbound message', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/401.json')
                .query({ fields: 'body' })
                .reply(200, {
                    data: {
                        id: 401,
                        body: '\nConversation(1 messages)\nBEGIN\n------------\nFirst message\n------------\nEND\n'
                    }
                }, mockRateLimitHeaders);
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);
            nock(apiUrl)
                .patch('/api/v4/communications/401.json')
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);
            const timeEntryScope = nock(apiUrl)
                .post('/api/v4/activities.json', body => body.data.type === 'TimeEntry'
                    && body.data.communication.id === '401'
                    && body.data.matter.id === 201
                    && body.data.note.startsWith('SMS message with John Doe'))
                .reply(201, { data: { id: 601 } }, mockRateLimitHeaders);

            const outboundMessage = { ...mockMessageData, direction: 'Outbound', subject: 'Reply' };
            delete outboundMessage.typingDurationMs;

            const result = await clio.updateMessageLog({
                user: {
                    ...mockUser,
                    userSettings: { smsTimeTrackingEnabled: { value: true } }
                },
                contactInfo: mockContact,
                existingMessageLog,
                message: outboundMessage,
                authHeader,
                additionalSubmission: { matters: 201 }
            });

            expect(timeEntryScope.isDone()).toBe(true);
            expect(result.extraDataTracking).toBeDefined();
        });
    });

    // ==================== Additional findContact scenarios ====================
    describe('findContact with overridingFormat', () => {
        it('should search with formatted phone numbers when overridingFormat is provided', async () => {
            // First query with original number
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            // Second query with formatted number
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        type: 'Person',
                        updated_at: '2024-01-15T10:00:00Z'
                    }]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '(***) ***-****',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.length).toBeGreaterThan(0);
        });

        it('should skip duplicate contacts in search results', async () => {
            // Same contact returned from multiple queries
            const contactData = {
                id: 101,
                name: 'John Doe',
                type: 'Person',
                updated_at: '2024-01-15T10:00:00Z'
            };

            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, { data: [contactData] }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            // Second query returns same contact
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, { data: [contactData] }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+14155551234',
                overridingFormat: '***-***-****',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            // Should only have 2 entries: the contact and "create new contact"
            expect(result.matchedContactInfo.length).toBe(2);
        });

        it('should handle invalid phone number format gracefully', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: 'invalid-number',
                overridingFormat: '(***) ***-****',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo.find(c => c.isNewContact)).toBeDefined();
        });
    });

    // ==================== Image Message Logging ====================
    describe('createMessageLog - Image Messages', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234', type: 'Person' });
        const mockMessageData = createMockMessage();

        it('should create an image message log with successful upload', async () => {
            // User info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            // Download image
            nock('https://media.example.com')
                .get('/image.jpg')
                .reply(200, Buffer.from('fake-image-data'));

            // Create document
            nock(apiUrl)
                .post(/\/api\/v4\/documents/)
                .reply(200, {
                    data: {
                        id: 501,
                        latest_document_version: {
                            uuid: 'doc-uuid-123',
                            put_url: 'https://upload.clio.com/upload',
                            put_headers: [
                                { name: 'Content-Type', value: 'image/jpeg' }
                            ]
                        }
                    }
                }, mockRateLimitHeaders);

            // Upload to put_url
            nock('https://upload.clio.com')
                .put('/upload')
                .reply(200);

            // Patch document as fully uploaded
            nock(apiUrl)
                .patch(/\/api\/v4\/documents\/501/)
                .reply(200, {
                    data: {
                        id: 501,
                        latest_document_version: { fully_uploaded: true }
                    }
                }, mockRateLimitHeaders);

            // Create communication
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, { data: { id: 601 } }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { matters: 201 },
                recordingLink: null,
                faxDocLink: null,
                faxDownloadLink: null,
                imageLink: 'https://media.example.com/image.jpg',
                imageDownloadLink: 'https://media.example.com/image.jpg',
                imageContentType: 'image/jpeg',
                videoLink: null
            });

            expect(result.logId).toBe(601);
        });

        it('should handle image upload failure gracefully', async () => {
            // User info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            // Download image fails
            nock('https://media.example.com')
                .get('/image.jpg')
                .replyWithError('Network error');

            // Create communication - should still succeed with error message
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, { data: { id: 602 } }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: null,
                faxDownloadLink: null,
                imageLink: 'https://media.example.com/image.jpg',
                imageDownloadLink: 'https://media.example.com/image.jpg',
                imageContentType: 'image/jpeg',
                videoLink: null
            });

            expect(result.logId).toBe(602);
        });

        it('should handle incomplete image upload', async () => {
            // User info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            // Download image
            nock('https://media.example.com')
                .get('/image.jpg')
                .reply(200, Buffer.from('fake-image-data'));

            // Create document
            nock(apiUrl)
                .post(/\/api\/v4\/documents/)
                .reply(200, {
                    data: {
                        id: 502,
                        latest_document_version: {
                            uuid: 'doc-uuid-456',
                            put_url: 'https://upload.clio.com/upload2',
                            put_headers: []
                        }
                    }
                }, mockRateLimitHeaders);

            // Upload to put_url
            nock('https://upload.clio.com')
                .put('/upload2')
                .reply(200);

            // Patch document - NOT fully uploaded
            nock(apiUrl)
                .patch(/\/api\/v4\/documents\/502/)
                .reply(200, {
                    data: {
                        id: 502,
                        latest_document_version: { fully_uploaded: false }
                    }
                }, mockRateLimitHeaders);

            // Create communication
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, { data: { id: 603 } }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: null,
                faxDownloadLink: null,
                imageLink: 'https://media.example.com/image.jpg',
                imageDownloadLink: 'https://media.example.com/image.jpg',
                imageContentType: 'image/png',
                videoLink: null
            });

            expect(result.logId).toBe(603);
        });
    });

    // ==================== Fax Message Logging ====================
    describe('createMessageLog - Fax Messages', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234', type: 'Person' });
        const mockMessageData = createMockMessage({ messageStatus: 'Received', faxPageCount: 3 });

        it('should create a fax message log with successful upload', async () => {
            // User info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            // Download fax
            nock('https://fax.example.com')
                .get('/document.pdf')
                .reply(200, Buffer.from('fake-pdf-data'));

            // Create document
            nock(apiUrl)
                .post(/\/api\/v4\/documents/)
                .reply(200, {
                    data: {
                        id: 503,
                        latest_document_version: {
                            uuid: 'fax-uuid-123',
                            put_url: 'https://upload.clio.com/fax-upload',
                            put_headers: [
                                { name: 'Content-Type', value: 'application/pdf' }
                            ]
                        }
                    }
                }, mockRateLimitHeaders);

            // Upload to put_url
            nock('https://upload.clio.com')
                .put('/fax-upload')
                .reply(200);

            // Patch document as fully uploaded
            nock(apiUrl)
                .patch(/\/api\/v4\/documents\/503/)
                .reply(200, {
                    data: {
                        id: 503,
                        latest_document_version: { fully_uploaded: true }
                    }
                }, mockRateLimitHeaders);

            // Create communication
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, { data: { id: 604 } }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { matters: 201 },
                recordingLink: null,
                faxDocLink: 'https://fax.example.com/view/document.pdf',
                faxDownloadLink: 'https://fax.example.com/document.pdf',
                imageLink: null,
                imageDownloadLink: null,
                imageContentType: null,
                videoLink: null
            });

            expect(result.logId).toBe(604);
        });

        it('should handle fax upload failure gracefully', async () => {
            // User info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            // Download fax fails
            nock('https://fax.example.com')
                .get('/document.pdf')
                .replyWithError('Network error');

            // Create communication - should still succeed with error message
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, { data: { id: 605 } }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: 'https://fax.example.com/view/document.pdf',
                faxDownloadLink: 'https://fax.example.com/document.pdf',
                imageLink: null,
                imageDownloadLink: null,
                imageContentType: null,
                videoLink: null
            });

            expect(result.logId).toBe(605);
        });

        it('should handle incomplete fax upload', async () => {
            // User info
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            // Download fax
            nock('https://fax.example.com')
                .get('/document.pdf')
                .reply(200, Buffer.from('fake-pdf-data'));

            // Create document
            nock(apiUrl)
                .post(/\/api\/v4\/documents/)
                .reply(200, {
                    data: {
                        id: 504,
                        latest_document_version: {
                            uuid: 'fax-uuid-456',
                            put_url: 'https://upload.clio.com/fax-upload2',
                            put_headers: []
                        }
                    }
                }, mockRateLimitHeaders);

            // Upload to put_url
            nock('https://upload.clio.com')
                .put('/fax-upload2')
                .reply(200);

            // Patch document - NOT fully uploaded
            nock(apiUrl)
                .patch(/\/api\/v4\/documents\/504/)
                .reply(200, {
                    data: {
                        id: 504,
                        latest_document_version: { fully_uploaded: false }
                    }
                }, mockRateLimitHeaders);

            // Create communication
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, { data: { id: 606 } }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: null,
                recordingLink: null,
                faxDocLink: 'https://fax.example.com/view/document.pdf',
                faxDownloadLink: 'https://fax.example.com/document.pdf',
                imageLink: null,
                imageDownloadLink: null,
                imageContentType: null,
                videoLink: null
            });

            expect(result.logId).toBe(606);
        });
    });

    // ==================== Video Message Logging ====================
    describe('createMessageLog - Video Messages', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234', type: 'Person' });
        const mockMessageData = createMockMessage();

        it('should create a video message log', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(201, { data: { id: 607 } }, mockRateLimitHeaders);

            const result = await clio.createMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                message: mockMessageData,
                additionalSubmission: { matters: 201 },
                recordingLink: null,
                faxDocLink: null,
                faxDownloadLink: null,
                imageLink: null,
                imageDownloadLink: null,
                imageContentType: null,
                videoLink: 'https://video.example.com/video.mp4'
            });

            expect(result.logId).toBe(607);
        });
    });

    // ==================== updateMessageLog with Image/Video ====================
    describe('updateMessageLog with media links', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phoneNumber: '+14155551234' });
        const mockMessageData = createMockMessage();
        const existingMessageLog = createMockExistingMessageLog({ thirdPartyLogId: '401' });

        it('should update message log with image link', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/401.json')
                .query({ fields: 'body' })
                .reply(200, {
                    data: {
                        id: 401,
                        body: '\nConversation(1 messages)\nBEGIN\n------------\nFirst message\n------------\nEND\n'
                    }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            nock(apiUrl)
                .patch('/api/v4/communications/401.json')
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);

            await clio.updateMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                existingMessageLog,
                message: mockMessageData,
                authHeader,
                imageLink: 'https://media.example.com/image.jpg',
                videoLink: null
            });

            // No return value to check, but no error means success
        });

        it('should update message log with video link', async () => {
            nock(apiUrl)
                .get('/api/v4/communications/401.json')
                .query({ fields: 'body' })
                .reply(200, {
                    data: {
                        id: 401,
                        body: '\nConversation(1 messages)\nBEGIN\n------------\nFirst message\n------------\nEND\n'
                    }
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'name' })
                .reply(200, { data: { name: 'Test User' } }, mockRateLimitHeaders);

            nock(apiUrl)
                .patch('/api/v4/communications/401.json')
                .reply(200, { data: { id: 401 } }, mockRateLimitHeaders);

            await clio.updateMessageLog({
                user: mockUser,
                contactInfo: mockContact,
                existingMessageLog,
                message: mockMessageData,
                authHeader,
                imageLink: null,
                videoLink: 'https://media.example.com/video.mp4'
            });

            // No return value to check, but no error means success
        });
    });

    // ==================== updateCallLog with admin assignment ====================
    describe('updateCallLog with admin assignment', () => {
        const existingCallLog = createMockExistingCallLog({ thirdPartyLogId: '301' });

        it('should update call log with admin assigned user from mapping', async () => {
            AdminConfigModel.findByPk.mockResolvedValue({
                userMappings: [
                    { rcExtensionId: 'ext-123', crmUserId: 888 }
                ]
            });

            // Existing call log details with sender as User
            const existingCallLogDetails = {
                id: 301,
                body: 'Existing body',
                senders: [{ id: 12345, type: 'User' }],
                receivers: [{ id: 101, type: 'Person' }]
            };

            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, { data: { id: 301 } }, mockRateLimitHeaders);

            const result = await clio.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: null,
                duration: null,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserRcId: 'ext-123'
                },
                composedLogDetails: 'Updated details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });

        it('should update call log with admin assigned user when receiver is User type', async () => {
            AdminConfigModel.findByPk.mockResolvedValue({
                userMappings: [
                    { rcExtensionId: ['ext-456', 'ext-789'], crmUserId: 999 }
                ]
            });

            // Existing call log details with receiver as User
            const existingCallLogDetails = {
                id: 301,
                body: 'Existing body',
                senders: [{ id: 101, type: 'Person' }],
                receivers: [{ id: 12345, type: 'User' }]
            };

            nock(apiUrl)
                .patch('/api/v4/communications/301.json')
                .reply(200, { data: { id: 301 } }, mockRateLimitHeaders);

            const result = await clio.updateCallLog({
                user: mockUser,
                existingCallLog,
                authHeader,
                recordingLink: null,
                subject: null,
                note: null,
                startTime: null,
                duration: null,
                result: null,
                aiNote: null,
                transcript: null,
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserRcId: 'ext-456'
                },
                composedLogDetails: 'Updated details',
                existingCallLogDetails,
                hashedAccountId: 'hash-123'
            });

            expect(result.returnMessage.messageType).toBe('success');
        });
    });

    // ==================== createCallLog with admin assignment from mapping ====================
    describe('createCallLog with admin assignment from mapping', () => {
        const mockContact = createMockContact({ id: 101, name: 'John Doe', phone: '+14155551234', type: 'Person' });
        const mockCallLogData = createMockCallLog();

        it('should use admin mapping when token decode fails', async () => {
            const jwt = require('@app-connect/core/lib/jwt');
            jwt.decodeJwt.mockImplementation(() => { throw new Error('Invalid token'); });

            UserModel.findByPk.mockResolvedValue(null);

            AdminConfigModel.findByPk.mockResolvedValue({
                userMappings: [
                    { rcExtensionId: 'ext-123', crmUserId: 777 }
                ]
            });

            nock(apiUrl)
                .post('/api/v4/communications.json', body => body.data.senders[0].id === 777)
                .reply(201, { data: { id: 307 } }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/activities.json')
                .reply(201, { data: { id: 407 } }, mockRateLimitHeaders);

            const result = await clio.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserToken: 'invalid-token',
                    adminAssignedUserRcId: 'ext-123',
                    nonBillable: false
                },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(307);
        });

        it('should use admin mapping with array of extension IDs', async () => {
            UserModel.findByPk.mockResolvedValue(null);

            AdminConfigModel.findByPk.mockResolvedValue({
                userMappings: [
                    { rcExtensionId: ['ext-100', 'ext-200'], crmUserId: 666 }
                ]
            });

            nock(apiUrl)
                .post('/api/v4/communications.json', body => body.data.senders[0].id === 666)
                .reply(201, { data: { id: 308 } }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/activities.json')
                .reply(201, { data: { id: 408 } }, mockRateLimitHeaders);

            const result = await clio.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test note',
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserRcId: 'ext-200',
                    nonBillable: false
                },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(308);
        });

        it('should handle inbound call direction with assigned user', async () => {
            // Reset the jwt.decodeJwt mock to default behavior (not throwing)
            const jwt = require('@app-connect/core/lib/jwt');
            jwt.decodeJwt.mockReturnValue({ id: 'assigned-user-id' });

            UserModel.findByPk.mockResolvedValue({
                platformAdditionalInfo: { id: 555 }
            });

            const inboundCallLog = { ...mockCallLogData, direction: 'Inbound' };

            // For inbound calls, the receiver is the User, so the assigned user ID should be in receivers
            nock(apiUrl)
                .post('/api/v4/communications.json', body => {
                    // Verify that assigned user ID is in receivers array
                    return body.data.receivers[0].id === 555 && body.data.receivers[0].type === 'User';
                })
                .reply(201, { data: { id: 309 } }, mockRateLimitHeaders);

            nock(apiUrl)
                .post('/api/v4/activities.json')
                .reply(201, { data: { id: 409 } }, mockRateLimitHeaders);

            const result = await clio.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: inboundCallLog,
                note: 'Test note',
                additionalSubmission: {
                    isAssignedToUser: true,
                    adminAssignedUserToken: 'valid-jwt-token',
                    nonBillable: false
                },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Call details',
                hashedAccountId: 'hash-123'
            });

            expect(result.logId).toBe(309);
        });
    });

    // ==================== getUserInfo timezone handling ====================
    describe('getUserInfo timezone handling', () => {
        it('should handle invalid timezone gracefully', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'id,name,time_zone' })
                .reply(200, {
                    data: {
                        id: 12345,
                        name: 'Test User',
                        time_zone: 'Invalid/Timezone'
                    }
                });

            const result = await clio.getUserInfo({ authHeader, hostname });

            expect(result.successful).toBe(true);
            expect(result.platformUserInfo.timezoneOffset).toBe(0);
        });

        it('should handle null timezone', async () => {
            nock(apiUrl)
                .get('/api/v4/users/who_am_i.json')
                .query({ fields: 'id,name,time_zone' })
                .reply(200, {
                    data: {
                        id: 12345,
                        name: 'Test User',
                        time_zone: null
                    }
                });

            const result = await clio.getUserInfo({ authHeader, hostname });

            expect(result.successful).toBe(true);
            expect(result.platformUserInfo.timezoneOffset).toBe(0);
        });
    });

    // ==================== findContactWithName with matters ====================
    describe('findContactWithName with matters', () => {
        it('should include matters in contact info', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query({ query: 'John Doe', fields: 'id,name,created_at,updated_at,primary_email_address,primary_phone_number' })
                .reply(200, {
                    data: [{
                        id: 101,
                        name: 'John Doe',
                        type: 'Person',
                        primary_email_address: 'john.doe@example.com',
                        primary_phone_number: '+14155551234'
                    }]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query({ client_id: '101', fields: 'id,display_number,description,status' })
                .reply(200, {
                    data: [
                        { id: 201, display_number: 'MAT-001', description: 'Open Matter', status: 'Open' },
                        { id: 202, display_number: 'MAT-002', description: 'Closed Matter', status: 'Closed' }
                    ]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query({ contact_id: '101', fields: 'matter{id,display_number,description,status}' })
                .reply(200, {
                    data: [
                        { matter: { id: 203, display_number: 'MAT-003', description: 'Related Open', status: 'Open' } },
                        { matter: { id: 204, display_number: 'MAT-004', description: 'Related Closed', status: 'Closed' } }
                    ]
                }, mockRateLimitHeaders);

            const result = await clio.findContactWithName({
                user: mockUser,
                authHeader,
                name: 'John Doe'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo[0].additionalInfo.matters).toBeDefined();
            // Should filter out closed matters from relationships
            expect(result.matchedContactInfo[0].additionalInfo.matters.length).toBe(2);
        });

        it('should handle user settings for default time entry and non-billable', async () => {
            const userWithSettings = createMockUser({
                ...mockUser,
                userSettings: {
                    clioDefaultTimeEntryTick: false,
                    clioDefaultNonBillableTick: true
                }
            });

            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query({ query: 'Jane', fields: 'id,name,created_at,updated_at,primary_email_address,primary_phone_number' })
                .reply(200, {
                    data: [{
                        id: 102,
                        name: 'Jane Smith',
                        primary_email_address: 'jane.smith@example.com',
                        primary_phone_number: '+14155555678'
                    }]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/matters.json')
                .query(true)
                .reply(200, {
                    data: [{ id: 301, display_number: 'MAT-005', status: 'Open' }]
                }, mockRateLimitHeaders);

            nock(apiUrl)
                .get('/api/v4/relationships.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContactWithName({
                user: userWithSettings,
                authHeader,
                name: 'Jane'
            });

            expect(result.successful).toBe(true);
            expect(result.matchedContactInfo[0].additionalInfo.logTimeEntry).toBe(false);
            expect(result.matchedContactInfo[0].additionalInfo.billableStatus).toEqual([
                { "const": "billable", "title": "Billable" },
                { "const": "non-billable", "title": "Non-billable" }
            ]);
        });
    });

    // ==================== Error Scenarios ====================
    describe('Error Scenarios', () => {
        it('should handle 401 unauthorized errors', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(401, { error: 'Unauthorized' });

            await expect(clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            })).rejects.toThrow();
        });

        it('should handle 429 rate limit errors', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(429, { error: 'Rate limit exceeded' }, {
                    'X-RateLimit-Remaining': '0'
                });

            await expect(clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            })).rejects.toThrow();
        });

        it('should handle 500 server errors', async () => {
            nock(apiUrl)
                .post('/api/v4/communications.json')
                .reply(500, { error: 'Internal server error' });

            const mockContact = createMockContact({ id: 101, type: 'Person' });
            const mockCallLogData = createMockCallLog();

            await expect(clio.createCallLog({
                user: mockUser,
                contactInfo: mockContact,
                authHeader,
                callLog: mockCallLogData,
                note: 'Test',
                additionalSubmission: { nonBillable: false },
                aiNote: null,
                transcript: null,
                composedLogDetails: 'Details',
                hashedAccountId: 'hash-123'
            })).rejects.toThrow();
        });

        it('should handle network errors', async () => {
            nock(apiUrl)
                .get('/api/v4/contacts.json')
                .query(true)
                .replyWithError('Network error');

            await expect(clio.findContact({
                user: mockUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            })).rejects.toThrow();
        });
    });

    // ==================== Regional URL Handling ====================
    describe('Regional URL Handling', () => {
        it('should use AU region URL for AU hostname', async () => {
            const auUser = createMockUser({
                ...mockUser,
                hostname: 'au.app.clio.com'
            });

            nock('https://au.app.clio.com')
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: auUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
        });

        it('should use EU region URL for EU hostname', async () => {
            const euUser = createMockUser({
                ...mockUser,
                hostname: 'eu.app.clio.com'
            });

            nock('https://eu.app.clio.com')
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: euUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
        });

        it('should use CA region URL for CA hostname', async () => {
            const caUser = createMockUser({
                ...mockUser,
                hostname: 'ca.app.clio.com'
            });

            nock('https://ca.app.clio.com')
                .get('/api/v4/contacts.json')
                .query(true)
                .reply(200, { data: [] }, mockRateLimitHeaders);

            const result = await clio.findContact({
                user: caUser,
                authHeader,
                phoneNumber: '+1 4155551234',
                overridingFormat: '',
                isExtension: 'false'
            });

            expect(result.successful).toBe(true);
        });
    });
});


export {};
