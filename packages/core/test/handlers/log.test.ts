// Use in-memory SQLite for isolated model tests
jest.mock('../../models/sequelize', () => {
  const { Sequelize } = require('sequelize');
  return {
    sequelize: new Sequelize({
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false,
    }),
  };
});

jest.mock('../../connector/registry');
jest.mock('../../lib/oauth');
jest.mock('../../lib/callLogComposer');
jest.mock('../../models/dynamo/noteCacheSchema', () => ({
  NoteCache: {
    get: jest.fn(),
    create: jest.fn()
  }
}));
jest.mock('../../models/dynamo/connectorSchema', () => ({
  Connector: {
    getProxyConfig: jest.fn()
  }
}));
jest.mock('axios');
jest.mock('../../lib/analytics', () => ({ track: jest.fn() }));
const analytics = require('../../lib/analytics');

const logHandler = require('../../handlers/log');
const { CallLogModel } = require('../../models/callLogModel');
const { MessageLogModel } = require('../../models/messageLogModel');
const { UserModel } = require('../../models/userModel');
const { AccountDataModel } = require('../../models/accountDataModel');
const { CacheModel } = require('../../models/cacheModel');
const connectorRegistry = require('../../connector/registry');
const oauth = require('../../lib/oauth');
const { composeCallLog } = require('../../lib/callLogComposer');
const { NoteCache } = require('../../models/dynamo/noteCacheSchema');
const { Connector } = require('../../models/dynamo/connectorSchema');
const axios = require('axios');
const { sequelize } = require('../../models/sequelize');
const originalNodeEnv = process.env.NODE_ENV;
afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});
const { getHashValue } = require('../../lib/util');
const { MessageLogResponseSchema } = require('../../contracts');
const {
  buildCallLogUser,
  buildCallLogIncomingData,
  buildCallLogUpdateData,
  rcCallLogRecordCases,
  rcCallLogResultCases,
  callLogAuthCases,
  callLogDatabaseFailureCases,
  callLogResultCases,
  callLogUpdateInputCases,
} = require('../data/callLoggingCases');
const {
  buildMessageLogUser,
  buildMessageIncomingData,
  cloneRingCentralMessageRecord,
  rcMessageFormatCases,
  rcMessageMediaCases,
  rcMessageStatusCases,
  messageLogLifecycleCases,
  messageLogAuthCases,
  messageLogDatabaseFailureCases,
  messageLogResultCases,
  oldestFirstMessageCase,
} = require('../data/messageLoggingCases');

describe('Log Handler', () => {
  beforeAll(async () => {
    await CallLogModel.sync({ force: true });
    await MessageLogModel.sync({ force: true });
    await UserModel.sync({ force: true });
    await AccountDataModel.sync({ force: true });
    await CacheModel.sync({ force: true });
  });

  afterEach(async () => {
    await CallLogModel.destroy({ where: {} });
    await MessageLogModel.destroy({ where: {} });
    await UserModel.destroy({ where: {} });
    await AccountDataModel.destroy({ where: {} });
    await CacheModel.destroy({ where: {} });
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await sequelize.close();
  });

  describe('createCallLog', () => {
    const mockUser = {
      id: 'test-user-id',
      platform: 'testCRM',
      accessToken: 'test-access-token',
      rcAccountId: '12345',
      platformAdditionalInfo: {}
    };

    const mockIncomingData = {
      logInfo: {
        sessionId: 'session-123',
        telephonySessionId: 'tel-session-123',
        id: 'call-id-123',
        direction: 'Outbound',
        startTime: new Date().toISOString(),
        duration: 120,
        result: 'Completed',
        from: { phoneNumber: '+1234567890' },
        to: { phoneNumber: '+0987654321' },
        recording: { link: 'https://recording.link' }
      },
      contactId: 'contact-123',
      contactType: 'Contact',
      contactName: 'Test Contact',
      note: 'Test note',
      aiNote: '',
      transcript: '',
      additionalSubmission: {},
      activityCompletionReady: true
    };

    async function runAsyncCallPluginLog(overrides: any = {}) {
      const endpointUrl = overrides.endpointUrl ?? 'https://plugins.example.com/plugin/asyncPlugin';
      const tokenSyncUrl = overrides.tokenSyncUrl ?? 'https://plugins.example.com/plugin/asyncPlugin/token';
      const isAsync = overrides.isAsync ?? true;
      const originalAppServer = process.env.APP_SERVER;
      process.env.APP_SERVER = 'https://app.example.com';
      try {
        await UserModel.create({ ...mockUser, hashedRcExtensionId: 'owner-hash' });
        await AccountDataModel.create({
          rcAccountId: mockUser.rcAccountId,
          platformName: 'asyncPlugin',
          dataKey: 'pluginData',
          data: {
            name: 'plugin.async',
            supportedLogTypes: ['call'],
            isAsync,
            endpointUrl,
            tokenSyncUrl,
            jwtToken: 'plugin-jwt-token'
          }
        });

        const mockConnector = {
          getAuthType: jest.fn().mockResolvedValue('apiKey'),
          getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
          getLogFormatType: jest.fn().mockReturnValue('text/plain'),
          createCallLog: jest.fn().mockResolvedValue({
            logId: 'new-log-async',
            returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
          })
        };
        connectorRegistry.getConnector.mockReturnValue(mockConnector);
        composeCallLog.mockReturnValue('Composed log details');
        axios.post.mockImplementation((url) => {
          if (url === 'https://plugins.example.com/plugin/asyncPlugin/token') {
            return Promise.resolve({
              headers: {
                'x-refreshed-jwt-token': 'synced-plugin-jwt'
              }
            });
          }
          return Promise.resolve({ data: isAsync ? { accepted: true } : mockIncomingData, headers: {} });
        });

        const result = await logHandler.createCallLog({
          platform: 'testCRM',
          userId: 'test-user-id',
          incomingData: mockIncomingData,
          hashedAccountId: 'hashed-123',
          isFromSSCL: false
        });
        const cache = await CacheModel.findOne({
          where: {
            cacheKey: 'asyncPluginTask-asyncPlugin'
          }
        });
        const pluginCall = axios.post.mock.calls.find(([url]) => url === 'https://plugins.example.com/plugin/asyncPlugin');

        return {
          result,
          cache,
          pluginCall,
          connector: mockConnector
        };
      } finally {
        if (originalAppServer) {
          process.env.APP_SERVER = originalAppServer;
        } else {
          delete process.env.APP_SERVER;
        }
      }
    }

    test.each([false, true])('runs an installed local HTTP call plugin in development with isAsync=%s', async (isAsync) => {
      process.env.NODE_ENV = 'development';
      const endpointUrl = 'http://localhost:6067/plugin';
      const { result, cache, connector } = await runAsyncCallPluginLog({ endpointUrl, tokenSyncUrl: 'http://localhost:6067/token', isAsync });
      expect(result.successful).toBe(true);
      expect(connector.createCallLog).toHaveBeenCalledTimes(1);
      expect(axios.post.mock.calls.some(([target]) => target === endpointUrl)).toBe(true);
      if (isAsync) expect(cache.status).not.toBe('failed');
    });

    test.each(['endpointUrl', 'tokenSyncUrl'])('blocks a stored async %s without rolling back CRM logging', async (field) => {
      process.env.NODE_ENV = 'production';
      const url = 'https://127.0.0.1/private';
      const { result, cache } = await runAsyncCallPluginLog({ [field]: url });
      expect(result.successful).toBe(true);
      expect(cache.status).toBe('failed');
      expect(axios.post.mock.calls.some(([target]) => target === url)).toBe(false);
    });

    test('blocks a stored synchronous private endpoint before primary CRM logging', async () => {
      process.env.NODE_ENV = 'production';
      const url = 'https://127.0.0.1/private';
      const { result, connector } = await runAsyncCallPluginLog({ endpointUrl: url, isAsync: false });
      expect(result.successful).toBe(false);
      expect(connector.createCallLog).not.toHaveBeenCalled();
      expect(axios.post.mock.calls.some(([target]) => target === url)).toBe(false);
    });

    test('should not create a second CRM log when the same call arrives with a different sessionId format', async () => {
      await CallLogModel.create({
        id: 'tel-session-123',
        sessionId: 'tel-session-123',
        platform: 'testCRM',
        thirdPartyLogId: 'third-party-first',
        userId: 'test-user-id'
      });
      const mockConnector = { createCallLog: jest.fn() };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          ...mockIncomingData,
          logInfo: { ...mockIncomingData.logInfo, sessionId: '3561547735011' }
        },
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result.successful).toBe(false);
      expect(result.returnMessage.messageType).toBe('warning');
      expect(mockConnector.createCallLog).not.toHaveBeenCalled();
      expect(await CallLogModel.count({ where: { id: 'tel-session-123' } })).toBe(1);
    });

    test('rejects a RingEX telephony session ID used as the call-log session ID before claiming the write', async () => {
      const telephonySessionId = 's-ringex-session';
      const claimCall = jest.spyOn(CacheModel, 'bulkCreate');

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: mockUser.id,
        incomingData: {
          ...mockIncomingData,
          logInfo: { ...mockIncomingData.logInfo, sessionId: telephonySessionId, telephonySessionId }
        },
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result).toMatchObject({ successful: false, returnMessage: { messageType: 'warning' } });
      expect(claimCall).not.toHaveBeenCalled();
      expect(connectorRegistry.getConnector).not.toHaveBeenCalled();
      expect(await CallLogModel.count()).toBe(0);
    });

    test.each([
      ['RingCX call', { source: 'ringcx' }],
      ['finalized RingEX conference', { isConferenceCall: true, action: 'Phone Call' }],
    ])('allows a %s with the same call-log and telephony session IDs', async (_label, callFields) => {
      await UserModel.create(mockUser);
      const callId = 's-shared-session';
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createCallLog: jest.fn().mockResolvedValue({ logId: 'crm-log' })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: mockUser.id,
        incomingData: {
          ...mockIncomingData,
          logInfo: { ...mockIncomingData.logInfo, ...callFields, sessionId: callId, telephonySessionId: callId }
        },
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result).toMatchObject({ successful: true, logId: 'crm-log' });
      expect(mockConnector.createCallLog).toHaveBeenCalledTimes(1);
      expect(await CallLogModel.count({ where: { id: callId, sessionId: callId } })).toBe(1);
    });

    test('creates one CRM log when the client and server-side logging submit the same call concurrently', async () => {
      await UserModel.create(mockUser);
      let notifyCrmStarted!: () => void;
      let releaseCrm!: () => void;
      const crmStarted = new Promise<void>(resolve => { notifyCrmStarted = resolve; });
      const crmCanComplete = new Promise<void>(resolve => { releaseCrm = resolve; });
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createCallLog: jest.fn()
          .mockImplementationOnce(async () => {
            notifyCrmStarted();
            await crmCanComplete;
            return { logId: 'server-crm-log' };
          })
          .mockResolvedValueOnce({ logId: 'client-crm-log' })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      const request = {
        platform: 'testCRM',
        userId: mockUser.id,
        hashedAccountId: 'hashed-123',
        incomingData: { ...mockIncomingData, hashedExtensionId: 'owner-hash', extensionNumber: '101' },
      };

      const serverRequest = logHandler.createCallLog({
        ...request,
        isFromSSCL: true,
        incomingData: {
          ...request.incomingData,
          logInfo: { ...mockIncomingData.logInfo, sessionId: '3561547735011' },
        },
      });

      await crmStarted;
      let notifyClaimCollision!: () => void;
      const claimCollision = new Promise<void>(resolve => { notifyClaimCollision = resolve; });
      const bulkCreateClaims = CacheModel.bulkCreate.bind(CacheModel);
      jest.spyOn(CacheModel, 'bulkCreate').mockImplementationOnce(async (claims) => {
        try {
          return await bulkCreateClaims(claims);
        } catch (error) {
          if ((error as Error).name === 'SequelizeUniqueConstraintError') notifyClaimCollision();
          throw error;
        }
      });

      const clientRequest = logHandler.createCallLog({ ...request, isFromSSCL: false });
      try {
        await Promise.race([claimCollision, clientRequest]);
      } finally {
        releaseCrm();
      }

      await expect(serverRequest).resolves.toMatchObject({ successful: true, logId: 'server-crm-log' });
      await expect(clientRequest).resolves.toMatchObject({
        successful: false,
        returnMessage: { message: 'Existing log for session session-123', messageType: 'warning' }
      });
      expect(mockConnector.createCallLog).toHaveBeenCalledTimes(1);
      expect(await CallLogModel.count({ where: { id: 'tel-session-123' } })).toBe(1);
    });

    test('should return warning when call log already exists for session', async () => {
      // Arrange
      await CallLogModel.create({
        id: 'existing-log',
        sessionId: 'session-123',
        platform: 'testCRM',
        thirdPartyLogId: 'third-party-123',
        userId: 'test-user-id'
      });

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.messageType).toBe('warning');
      expect(result.returnMessage.message).toContain('Existing log for session');
    });

    test('should allow same session when extensionNumber is different', async () => {
      // Arrange
      await UserModel.create(mockUser);
      await CallLogModel.create({
        id: 'tel-session-123',
        sessionId: 'session-123',
        extensionNumber: '101',
        platform: 'testCRM',
        thirdPartyLogId: 'third-party-101',
        userId: 'test-user-id'
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'new-log-102',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');

      const incomingData = {
        ...mockIncomingData,
        logInfo: {
          ...mockIncomingData.logInfo,
          extensionNumber: '102'
        }
      };

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(true);
      const savedLog = await CallLogModel.findOne({
        where: {
          sessionId: 'session-123',
          extensionNumber: '102'
        }
      });
      expect(savedLog).not.toBeNull();
      expect(savedLog.thirdPartyLogId).toBe('new-log-102');
    });

    test('should block duplicate client log when SSCL already logged same hashed extension', async () => {
      // Arrange
      const hashedExtensionId = getHashValue('rc-ext-1', 'test-hash-key');
      await CallLogModel.create({
        id: 'tel-session-123',
        sessionId: 'session-123',
        extensionNumber: '',
        hashedExtensionId,
        platform: 'testCRM',
        thirdPartyLogId: 'sscl-log',
        userId: 'test-user-id'
      });

      const incomingData = {
        ...mockIncomingData,
        extensionNumber: '101',
        hashedExtensionId
      };

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.message).toContain('Existing log for session');
    });

    test('should derive hashed extension id from SSCL raw rcExtensionId when saving', async () => {
      // Arrange
      process.env.HASH_KEY = 'test-hash-key';
      await UserModel.create(mockUser);

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'new-sscl-log',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');

      const incomingData = {
        ...mockIncomingData,
        rcExtensionId: 'rc-ext-1'
      };

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: true
      });

      // Assert
      expect(result.successful).toBe(true);
      const savedLog = await CallLogModel.findOne({
        where: {
          sessionId: 'session-123',
          hashedExtensionId: getHashValue('rc-ext-1', 'test-hash-key')
        }
      });
      expect(savedLog).not.toBeNull();
      expect(savedLog.thirdPartyLogId).toBe('new-sscl-log');
    });

    test('should return warning when user not found', async () => {
      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'non-existent-user',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.message).toBe('User not found');
    });

    test('should return warning when user has no access token', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: null
      });

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.message).toBe('User not found');
    });

    test('should return warning when contact not found', async () => {
      // Arrange
      await UserModel.create(mockUser);

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');

      const incomingDataNoContact = {
        ...mockIncomingData,
        contactId: null
      };

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: incomingDataNoContact,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.message).toContain('Contact not found for number');
    });

    test('saves and returns the contact resolved by the connector during inbound logging', async () => {
      await UserModel.create(mockUser);
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        canResolveCallLogContact: jest.fn().mockReturnValue(true),
        createCallLog: jest.fn().mockResolvedValue({ logId: 'crm-log-id', resolvedContactId: 'resolved-contact-id' })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      const callLog = { ...mockIncomingData.logInfo, direction: 'Inbound', from: undefined };

      const result = await logHandler.createCallLog({
        platform: mockUser.platform,
        userId: mockUser.id,
        incomingData: { ...mockIncomingData, contactId: null, logInfo: callLog },
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(mockConnector.canResolveCallLogContact).toHaveBeenCalledWith({ callLog });
      expect(mockConnector.createCallLog).toHaveBeenCalledWith(expect.objectContaining({
        contactInfo: expect.objectContaining({ id: null }),
      }));
      expect(result).toMatchObject({ successful: true, logId: 'crm-log-id', contactId: 'resolved-contact-id' });
      const savedLog = await CallLogModel.findOne({ where: { sessionId: callLog.sessionId } });
      expect(savedLog).toMatchObject({ contactId: 'resolved-contact-id' });
    });

    test('should successfully create call log with apiKey auth', async () => {
      // Arrange
      await UserModel.create(mockUser);

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'new-log-123',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');
      const incomingData = {
        ...mockIncomingData,
        recordingUrl: 'https://media.example/recording.mp3',
        recordingDownloadLink: 'https://media.example/download.mp3'
      };

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logId).toBe('new-log-123');
      expect(mockConnector.getBasicAuth).toHaveBeenCalledWith({ apiKey: 'test-access-token' });
      expect(mockConnector.createCallLog).toHaveBeenCalledWith(expect.objectContaining({
        callLog: incomingData.logInfo,
        activityCompletionReady: true
      }));
      const [createParams] = mockConnector.createCallLog.mock.calls[0];
      expect(createParams).not.toHaveProperty('recordingUrl');
      expect(createParams).not.toHaveProperty('recordingDownloadLink');

      // Verify call log was saved to database
      const savedLog = await CallLogModel.findOne({ where: { sessionId: 'session-123' } });
      expect(savedLog).not.toBeNull();
      expect(savedLog.thirdPartyLogId).toBe('new-log-123');
    });

    function buildUniqueConstraintError() {
      const error = new Error('Validation error');
      error.name = 'SequelizeUniqueConstraintError';
      return error;
    }

    test('should return the existing call log when a concurrent request saved it first', async () => {
      await UserModel.create(mockUser);
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'duplicate-log',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');
      jest.spyOn(CallLogModel, 'create').mockImplementationOnce(async () => {
        await CallLogModel.bulkCreate([{
          id: 'tel-session-123',
          sessionId: 'session-123',
          platform: 'testCRM',
          thirdPartyLogId: 'winner-log',
          userId: 'test-user-id',
          contactId: 'contact-123'
        }]);
        throw buildUniqueConstraintError();
      });

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result).toEqual({
        successful: true,
        logId: 'winner-log',
        returnMessage: { message: 'Call was already logged', messageType: 'success', ttl: 2000 }
      });
    });

    test('should report a database error when the conflicting call log cannot be found', async () => {
      await UserModel.create(mockUser);
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({ logId: 'duplicate-log' })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');
      jest.spyOn(CallLogModel, 'create').mockRejectedValueOnce(buildUniqueConstraintError());

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result.successful).toBe(false);
      expect(result.returnMessage).toEqual(expect.objectContaining({ messageType: 'warning' }));
    });

    test('should report a database error when the lookup after a conflict fails', async () => {
      await UserModel.create(mockUser);
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({ logId: 'duplicate-log' })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');
      jest.spyOn(CallLogModel, 'create').mockRejectedValueOnce(buildUniqueConstraintError());
      const findOne = CallLogModel.findOne.bind(CallLogModel);
      jest.spyOn(CallLogModel, 'findOne')
        .mockImplementationOnce(findOne)
        .mockRejectedValueOnce(new Error('Lookup failed'));

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result.successful).toBe(false);
      expect(result.returnMessage).toEqual(expect.objectContaining({ messageType: 'warning' }));
    });

    test('should call plugin with Bearer auth and without query jwt token', async () => {
      await UserModel.create(mockUser);
      await AccountDataModel.create({
        rcAccountId: mockUser.rcAccountId,
        platformName: 'testPlugin',
        dataKey: 'pluginData',
        data: {
          name: 'plugin.sample',
          supportedLogTypes: ['call'],
          isAsync: false,
          endpointUrl: 'https://plugins.example.com/plugin/testPlugin',
          jwtToken: 'plugin-jwt-token'
        }
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'new-log-123',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');

      axios.post.mockResolvedValue({
        data: {
          ...mockIncomingData,
          note: 'updated by plugin'
        },
        headers: {
          'x-refreshed-jwt-token': 'refreshed-plugin-jwt'
        }
      });

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result.successful).toBe(true);
      expect(axios.post).toHaveBeenCalledWith(
        'https://plugins.example.com/plugin/testPlugin',
        { data: mockIncomingData, config: null, hashedExtensionId: null },
        expect.objectContaining({
          proxy: false,
          headers: {
            Authorization: 'Bearer plugin-jwt-token'
          }
        })
      );
    });

    test('should use aiNote and transcript returned by sync plugin for new call log', async () => {
      await UserModel.create(mockUser);
      await AccountDataModel.create({
        rcAccountId: mockUser.rcAccountId,
        platformName: 'testPlugin',
        dataKey: 'pluginData',
        data: {
          name: 'plugin.redaction',
          supportedLogTypes: ['call'],
          isAsync: false,
          endpointUrl: 'https://plugins.example.com/plugin/testPlugin',
          jwtToken: 'plugin-jwt-token'
        }
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'new-log-123',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');

      axios.post.mockResolvedValue({
        data: {
          ...mockIncomingData,
          aiNote: 'summary with card XXXX XXXX XXXX 2736',
          transcript: 'transcript with card XXXX XXXX XXXX 2736'
        },
        headers: {}
      });

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          ...mockIncomingData,
          aiNote: 'summary with card 4111 1111 1111 2736',
          transcript: 'transcript with card 4111 1111 1111 2736'
        },
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result.successful).toBe(true);
      expect(composeCallLog).toHaveBeenCalledWith(expect.objectContaining({
        aiNote: 'summary with card XXXX XXXX XXXX 2736',
        transcript: 'transcript with card XXXX XXXX XXXX 2736'
      }));
      expect(mockConnector.createCallLog).toHaveBeenCalledWith(expect.objectContaining({
        aiNote: 'summary with card XXXX XXXX XXXX 2736',
        transcript: 'transcript with card XXXX XXXX XXXX 2736'
      }));
    });

    test('should create pending async task cache after async call plugin log creation', async () => {
      const { result, cache } = await runAsyncCallPluginLog();

      expect(result.successful).toBe(true);
      expect(cache).not.toBeNull();
      expect(cache.status).toBe('pending');
      expect(cache.userId).toBe('test-user-id');
      expect(cache.data.pluginId).toBe('asyncPlugin');
      expect(analytics.track).toHaveBeenCalledWith(expect.objectContaining({ eventName: 'Plugin Execution Started', extensionId: 'owner-hash', extras: expect.objectContaining({ pluginId: 'asyncPlugin', executionMode: 'async', executionId: cache.id }) }));
      expect(analytics.track).not.toHaveBeenCalledWith(expect.objectContaining({ eventName: 'Plugin Execution Finished' }));
      expect(cache.data.sessionId).toBe('session-123');
      expect(cache.data.thirdPartyLogId).toBe('new-log-async');
      expect(cache.expiry.getTime() - Date.now()).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);
    });

    test('should pass async task callback details and refreshed token to call plugin', async () => {
      const { cache, pluginCall } = await runAsyncCallPluginLog();

      expect(pluginCall).toBeTruthy();
      expect(pluginCall[1]).toEqual({
        data: mockIncomingData,
        config: null,
        asyncTaskId: cache.id,
        callbackUrl: `https://app.example.com/plugin/async-callback/${cache.id}`,
        hashedExtensionId: 'owner-hash'
      });
      expect(pluginCall[2]).toMatchObject({
        proxy: false,
        headers: {
          Authorization: 'Bearer synced-plugin-jwt'
        }
      });
    });

    test('should mark async plugin task failed when token sync URL is missing', async () => {
      await UserModel.create(mockUser);
      await AccountDataModel.create({
        rcAccountId: mockUser.rcAccountId,
        platformName: 'asyncPlugin',
        dataKey: 'pluginData',
        data: {
          name: 'plugin.async',
          supportedLogTypes: ['call'],
          isAsync: true,
          endpointUrl: 'https://plugins.example.com/plugin/asyncPlugin',
          jwtToken: 'plugin-jwt-token'
        }
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'new-log-async-failed',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');

      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      expect(result.successful).toBe(true);
      const cache = await CacheModel.findOne({
        where: {
          cacheKey: 'asyncPluginTask-asyncPlugin'
        }
      });
      expect(cache).not.toBeNull();
      expect(cache.status).toBe('failed');
      expect(cache.data.message).toBe('Plugin token sync URL is not set');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('should successfully create call log with oauth auth', async () => {
      // Arrange
      const oauthUser = { ...mockUser };
      await UserModel.create(oauthUser);

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('oauth'),
        getOauthInfo: jest.fn().mockResolvedValue({
          clientId: 'client-id',
          clientSecret: 'client-secret',
          accessTokenUri: 'https://token.url',
          authorizationUri: 'https://auth.url'
        }),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'oauth-log-123',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const mockOAuthApp = {};
      oauth.getOAuthApp.mockReturnValue(mockOAuthApp);
      oauth.checkAndRefreshAccessToken.mockResolvedValue({
        ...oauthUser,
        accessToken: 'refreshed-token'
      });
      composeCallLog.mockReturnValue('Composed log details');

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logId).toBe('oauth-log-123');
      expect(oauth.checkAndRefreshAccessToken).toHaveBeenCalled();
    });

    test('should use cached note when USE_CACHE is enabled and isFromSSCL', async () => {
      // Arrange
      process.env.USE_CACHE = 'true';
      await UserModel.create(mockUser);

      NoteCache.get.mockResolvedValue({ note: 'Cached note' });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'cached-log-123',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log details');

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: mockIncomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: true
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(NoteCache.get).toHaveBeenCalledWith({ sessionId: 'session-123' });

      // Clean up
      delete process.env.USE_CACHE;
    });
  });

  describe('getCallLog', () => {
    test('should return error when user not found', async () => {
      // Act
      const result = await logHandler.getCallLog({
        userId: 'non-existent-user',
        sessionIds: 'session-1,session-2',
        platform: 'testCRM',
        requireDetails: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.message).toBe('Contact not found');
    });

    test('should return error when no session IDs provided', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token'
      });

      // Act
      const result = await logHandler.getCallLog({
        userId: 'test-user-id',
        sessionIds: null,
        platform: 'testCRM',
        requireDetails: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.message).toBe('No session IDs provided');
    });

    test('should return matched logs without details', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token'
      });

      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        platform: 'testCRM',
        thirdPartyLogId: 'log-1',
        userId: 'test-user-id'
      });

      // Act
      const result = await logHandler.getCallLog({
        userId: 'test-user-id',
        sessionIds: 'session-1,session-2',
        platform: 'testCRM',
        requireDetails: false
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logs).toHaveLength(2);
      expect(result.logs[0]).toEqual({
        sessionId: 'session-1',
        matched: true,
        logId: 'log-1'
      });
      expect(result.logs[1]).toEqual({
        sessionId: 'session-2',
        matched: false
      });
    });

    test('should filter matched logs by extensionNumber when provided', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token'
      });

      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        extensionNumber: '101',
        platform: 'testCRM',
        thirdPartyLogId: 'log-101',
        userId: 'test-user-id'
      });
      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        extensionNumber: '102',
        platform: 'testCRM',
        thirdPartyLogId: 'log-102',
        userId: 'test-user-id'
      });

      // Act
      const result = await logHandler.getCallLog({
        userId: 'test-user-id',
        sessionIds: 'session-1',
        extensionNumber: '102',
        platform: 'testCRM',
        requireDetails: false
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logs).toEqual([{
        sessionId: 'session-1',
        matched: true,
        logId: 'log-102'
      }]);
    });

    test('should match SSCL log by hashedExtensionId when extensionNumber differs', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token'
      });

      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        extensionNumber: '',
        hashedExtensionId: 'hashed-ext-1',
        platform: 'testCRM',
        thirdPartyLogId: 'sscl-log',
        userId: 'test-user-id'
      });

      // Act
      const result = await logHandler.getCallLog({
        userId: 'test-user-id',
        sessionIds: 'session-1',
        extensionNumber: '101',
        hashedExtensionId: 'hashed-ext-1',
        platform: 'testCRM',
        requireDetails: false
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logs).toEqual([{
        sessionId: 'session-1',
        matched: true,
        logId: 'sscl-log'
      }]);
    });

    test('should keep session-only lookup backward compatible when extensionNumber is empty', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token'
      });

      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        extensionNumber: '',
        platform: 'testCRM',
        thirdPartyLogId: 'legacy-log',
        userId: 'test-user-id'
      });
      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        extensionNumber: '102',
        platform: 'testCRM',
        thirdPartyLogId: 'extension-log',
        userId: 'test-user-id'
      });

      // Act
      const result = await logHandler.getCallLog({
        userId: 'test-user-id',
        sessionIds: 'session-1',
        platform: 'testCRM',
        requireDetails: false
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logs).toEqual([{
        sessionId: 'session-1',
        matched: true,
        logId: 'legacy-log'
      }]);
    });

    test('should return matched logs with details when requireDetails is true', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });

      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        platform: 'testCRM',
        thirdPartyLogId: 'log-1',
        userId: 'test-user-id',
        contactId: 'contact-1'
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getCallLog: jest.fn().mockResolvedValue({
          callLogInfo: { subject: 'Test Call', note: 'Test note' },
          returnMessage: { message: 'Success', messageType: 'success' }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await logHandler.getCallLog({
        userId: 'test-user-id',
        sessionIds: 'session-1',
        platform: 'testCRM',
        requireDetails: true
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logs).toHaveLength(1);
      expect(result.logs[0].matched).toBe(true);
      expect(result.logs[0].logData).toEqual({ subject: 'Test Call', note: 'Test note' });
      expect(mockConnector.getCallLog).toHaveBeenCalled();
    });

    test('should limit session IDs to 5', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token'
      });

      const sessionIds = 'session-1,session-2,session-3,session-4,session-5,session-6,session-7';

      // Act
      const result = await logHandler.getCallLog({
        userId: 'test-user-id',
        sessionIds,
        platform: 'testCRM',
        requireDetails: false
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logs).toHaveLength(5);
    });

    test('should skip session ID 0', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getCallLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await logHandler.getCallLog({
        userId: 'test-user-id',
        sessionIds: '0,session-1',
        platform: 'testCRM',
        requireDetails: true
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logs[0]).toEqual({ sessionId: '0', matched: false });
    });
  });

  describe('updateCallLog', () => {
    test('should return unsuccessful when no existing call log found', async () => {
      // Act
      const result = await logHandler.updateCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: { sessionId: 'non-existent-session' },
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
    });

    test('should return error when user not found for update', async () => {
      // Arrange
      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        platform: 'testCRM',
        thirdPartyLogId: 'log-1',
        userId: 'test-user-id'
      });

      // Act
      const result = await logHandler.updateCallLog({
        platform: 'testCRM',
        userId: 'non-existent-user',
        incomingData: { sessionId: 'session-1' },
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.message).toBe('Contact not found');
    });

    test('should successfully update call log', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });

      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        platform: 'testCRM',
        thirdPartyLogId: 'log-1',
        userId: 'test-user-id',
        contactId: 'contact-1'
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        getCallLog: jest.fn().mockResolvedValue({
          callLogInfo: { fullBody: 'Existing body', note: 'Existing note' }
        }),
        updateCallLog: jest.fn().mockResolvedValue({
          updatedNote: 'Updated note',
          returnMessage: { message: 'Updated', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Updated composed log');

      const incomingData = {
        sessionId: 'session-1',
        note: 'Updated note',
        subject: 'Updated subject',
        startTime: new Date().toISOString(),
        duration: 180,
        result: 'Completed',
        status: { code: 'Disconnected' },
        recordingUrl: 'https://media.example/recording.mp3',
        voicemailLink: 'https://ringcentral.github.io/ringcentral-media-reader/?media=voicemail-content',
        voicemailMessageId: 'voicemail-123',
        ringcx: { disposition: { name: 'Resolved' }, queue: { name: 'Support' } },
        activityCompletionReady: false
      };

      // Act
      const result = await logHandler.updateCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logId).toBe('log-1');
      expect(result.updatedNote).toBe('Updated note');
      expect(mockConnector.updateCallLog).toHaveBeenCalledWith(expect.objectContaining({
        status: incomingData.status,
        recordingUrl: incomingData.recordingUrl,
        voicemailLink: incomingData.voicemailLink,
        voicemailMessageId: incomingData.voicemailMessageId,
        activityCompletionReady: false
      }));
      expect(composeCallLog).toHaveBeenCalledWith(expect.objectContaining({
        voicemailLink: incomingData.voicemailLink,
        callLog: expect.objectContaining({ ringcx: incomingData.ringcx })
      }));
    });
  });

  describe('call logging data matrix', () => {
    function buildCallConnector(overrides = {}) {
      return {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('encoded-call-key'),
        getOauthInfo: jest.fn().mockResolvedValue({ tokenUrl: 'https://auth.example.test/token' }),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockResolvedValue({
          logId: 'provider-created-call-log',
          returnMessage: { message: 'Call logged', messageType: 'success', ttl: 3000 },
          extraDataTracking: {},
        }),
        getCallLog: jest.fn().mockResolvedValue({
          callLogInfo: {
            note: 'Existing provider note',
            fullLogResponse: { id: 'provider-call-log' },
          },
          returnMessage: { message: 'Call fetched', messageType: 'success', ttl: 3000 },
          extraDataTracking: {},
        }),
        updateCallLog: jest.fn().mockResolvedValue({
          updatedNote: 'Updated provider note',
          returnMessage: { message: 'Call updated', messageType: 'success', ttl: 3000 },
          extraDataTracking: {},
        }),
        ...overrides,
      };
    }

    async function seedCallLog({ sessionId, userId, extensionNumber = '101' }) {
      return CallLogModel.create({
        id: `telephony-${sessionId}`,
        sessionId,
        extensionNumber,
        platform: 'testCRM',
        thirdPartyLogId: `provider-${sessionId}`,
        userId,
        contactId: 'call-log-contact',
      });
    }

    test.each<[any]>(rcCallLogRecordCases as [any][])(
      'Create preserves the RingCentral $view payload for $label',
      async ({ record, expectedContactNumber, expectedHasRecording }) => {
        const suffix = String(record.id).replace(/\W+/g, '-').toLowerCase();
        const contactNumber = expectedContactNumber
          || (record.direction === 'Inbound' ? record.from.phoneNumber : record.to.phoneNumber);
        const hasRecording = expectedHasRecording ?? !!record.recording;
        const user = buildCallLogUser({ id: `rc-call-user-${suffix}` });
        const providerLogId = `provider-${record.id}`;
        await UserModel.create(user);

        const connector = buildCallConnector({
          createCallLog: jest.fn().mockResolvedValue({
            logId: providerLogId,
            returnMessage: { message: 'Call logged', messageType: 'success', ttl: 3000 },
            extraDataTracking: {},
          }),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);
        composeCallLog.mockReturnValue(`Composed ${record.id}`);

        const incomingData = buildCallLogIncomingData({ logInfo: record });
        const result = await logHandler.createCallLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData,
          hashedAccountId: 'hashed-account',
          isFromSSCL: false,
        });

        expect(result).toMatchObject({ successful: true, logId: providerLogId });
        expect(connector.createCallLog).toHaveBeenCalledWith(expect.objectContaining({
          callLog: incomingData.logInfo,
          contactInfo: expect.objectContaining({ phoneNumber: contactNumber }),
        }));
        expect(composeCallLog).toHaveBeenCalledWith(expect.objectContaining({
          callLog: incomingData.logInfo,
          recordingLink: hasRecording ? record.recording.contentUri : undefined,
        }));

        const persisted = await CallLogModel.findByPk(record.telephonySessionId || record.id);
        expect(persisted).toMatchObject({
          sessionId: record.sessionId,
          thirdPartyLogId: providerLogId,
        });
      },
    );

    test.each<[any]>(rcCallLogResultCases as [any][])(
      'Create forwards RingCentral result fields for $label',
      async ({ record, direction, result: callResult, duration }) => {
        const suffix = String(record.id).replace(/\W+/g, '-').toLowerCase();
        const user = buildCallLogUser({ id: `rc-result-user-${suffix}` });
        await UserModel.create(user);

        const connector = buildCallConnector({
          createCallLog: jest.fn().mockResolvedValue({
            logId: `provider-${record.id}`,
            returnMessage: { message: 'Call logged', messageType: 'success', ttl: 3000 },
            extraDataTracking: {},
          }),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);
        composeCallLog.mockReturnValue(`Composed ${record.id}`);

        const incomingData = buildCallLogIncomingData({ logInfo: record });
        const response = await logHandler.createCallLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData,
          hashedAccountId: 'hashed-account',
          isFromSSCL: false,
        });

        expect(response.successful).toBe(true);
        expect(connector.createCallLog).toHaveBeenCalledWith(expect.objectContaining({
          callLog: expect.objectContaining({
            direction,
            result: callResult,
            duration,
          }),
        }));
      },
    );

    test.each<[any]>(callLogAuthCases as [any][])(
      '$label returns a revoke result when OAuth refresh fails',
      async ({ operation, sessionId }) => {
        const user = buildCallLogUser({ id: `user-${operation}` });
        await UserModel.create(user);

        if (operation !== 'createCallLog') {
          await seedCallLog({ sessionId, userId: user.id });
        }

        const connector = buildCallConnector({
          getAuthType: jest.fn().mockResolvedValue('oauth'),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);
        oauth.getOAuthApp.mockReturnValue({ id: 'oauth-app' });
        oauth.checkAndRefreshAccessToken.mockResolvedValue(null);

        let result;
        if (operation === 'createCallLog') {
          result = await logHandler.createCallLog({
            platform: 'testCRM',
            userId: user.id,
            incomingData: buildCallLogIncomingData({
              logInfo: { sessionId, telephonySessionId: `telephony-${sessionId}` },
            }),
            hashedAccountId: 'hashed-account',
            isFromSSCL: false,
          });
        } else if (operation === 'getCallLog') {
          result = await logHandler.getCallLog({
            platform: 'testCRM',
            userId: user.id,
            sessionIds: sessionId,
            requireDetails: true,
          });
        } else {
          result = await logHandler.updateCallLog({
            platform: 'testCRM',
            userId: user.id,
            incomingData: buildCallLogUpdateData({ sessionId }),
            hashedAccountId: 'hashed-account',
            isFromSSCL: false,
          });
        }

        expect(result).toMatchObject({
          successful: false,
          isRevokeUserSession: true,
          returnMessage: {
            message: 'User session expired. Please connect again.',
            messageType: 'warning',
          },
        });
        expect(connector[operation]).not.toHaveBeenCalled();
      },
    );

    test.each<[any]>(callLogAuthCases as [any][])(
      '$label forwards proxy configuration through authentication and the connector operation',
      async ({ operation, sessionId, proxyId }) => {
        const user = buildCallLogUser({
          id: `proxy-user-${operation}`,
          platformAdditionalInfo: { proxyId },
        });
        await UserModel.create(user);

        if (operation !== 'createCallLog') {
          await seedCallLog({ sessionId, userId: user.id });
        }

        const proxyConfig = { id: proxyId, name: `Config for ${operation}` };
        Connector.getProxyConfig.mockResolvedValue(proxyConfig);
        const connector = buildCallConnector();
        connectorRegistry.getConnector.mockReturnValue(connector);
        composeCallLog.mockReturnValue('Composed proxy call log');

        if (operation === 'createCallLog') {
          await logHandler.createCallLog({
            platform: 'testCRM',
            userId: user.id,
            incomingData: buildCallLogIncomingData({
              logInfo: { sessionId, telephonySessionId: `telephony-${sessionId}` },
            }),
            hashedAccountId: 'hashed-account',
            isFromSSCL: false,
          });
        } else if (operation === 'getCallLog') {
          await logHandler.getCallLog({
            platform: 'testCRM',
            userId: user.id,
            sessionIds: sessionId,
            requireDetails: true,
          });
        } else {
          await logHandler.updateCallLog({
            platform: 'testCRM',
            userId: user.id,
            incomingData: buildCallLogUpdateData({ sessionId }),
            hashedAccountId: 'hashed-account',
            isFromSSCL: false,
          });
        }

        expect(Connector.getProxyConfig).toHaveBeenCalledWith(proxyId);
        expect(connector.getAuthType).toHaveBeenCalledWith({ proxyId, proxyConfig });
        expect(connector[operation]).toHaveBeenCalledWith(expect.objectContaining({
          proxyConfig,
        }));
      },
    );

    test.each<[any]>(callLogDatabaseFailureCases as [any][])(
      '$label returns a stable failure result',
      async ({ operation, modelMethod }) => {
        const sessionId = `database-${operation}-${modelMethod}`;
        const user = buildCallLogUser({ id: `database-user-${operation}-${modelMethod}` });

        if (operation === 'getCallLog' || modelMethod === 'create') {
          await UserModel.create(user);
        }

        const connector = buildCallConnector();
        connectorRegistry.getConnector.mockReturnValue(connector);
        composeCallLog.mockReturnValue('Composed database call log');
        jest.spyOn(CallLogModel, modelMethod).mockRejectedValueOnce(new Error(`Database ${modelMethod} failed`));

        let result;
        if (operation === 'createCallLog') {
          result = await logHandler.createCallLog({
            platform: 'testCRM',
            userId: user.id,
            incomingData: buildCallLogIncomingData({
              logInfo: { sessionId, telephonySessionId: `telephony-${sessionId}` },
            }),
            hashedAccountId: 'hashed-account',
            isFromSSCL: false,
          });
        } else if (operation === 'getCallLog') {
          result = await logHandler.getCallLog({
            platform: 'testCRM',
            userId: user.id,
            sessionIds: sessionId,
            requireDetails: false,
          });
        } else {
          result = await logHandler.updateCallLog({
            platform: 'testCRM',
            userId: user.id,
            incomingData: buildCallLogUpdateData({ sessionId }),
            hashedAccountId: 'hashed-account',
            isFromSSCL: false,
          });
        }

        expect(result.successful).toBe(false);
        expect(result.returnMessage).toEqual(expect.objectContaining({
          messageType: 'warning',
        }));
      },
    );

    test.each<[any]>(callLogResultCases as [any][])(
      'Create handles $label',
      async ({ connectorResult, expectedSuccessful, expectedLogId, expectedPersistedLogId }) => {
        const user = buildCallLogUser({ id: `result-user-${String(expectedLogId)}` });
        const sessionId = `result-session-${String(expectedLogId)}`;
        await UserModel.create(user);

        const connector = buildCallConnector({
          createCallLog: jest.fn().mockResolvedValue(connectorResult),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);
        composeCallLog.mockReturnValue('Composed result call log');

        const result = await logHandler.createCallLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData: buildCallLogIncomingData({
            logInfo: { sessionId, telephonySessionId: `telephony-${sessionId}` },
          }),
          hashedAccountId: 'hashed-account',
          isFromSSCL: false,
        });

        expect(result.successful).toBe(expectedSuccessful);
        expect(result.logId).toBe(expectedLogId);
        const persisted = await CallLogModel.findOne({ where: { sessionId } });
        if (expectedPersistedLogId === null) {
          expect(persisted).toBeNull();
        } else {
          expect(persisted.thirdPartyLogId).toBe(expectedPersistedLogId);
        }
      },
    );

    test.each<[any]>(callLogUpdateInputCases as [any][])(
      'Update $label',
      async ({
        label,
        logFormat,
        getResult,
        getError,
        expectedExistingBody,
        expectedExistingDetails,
        expectDetailLookup = true,
      }) => {
        const suffix = label.replace(/\W+/g, '-').toLowerCase();
        const sessionId = `update-input-${suffix}`;
        const user = buildCallLogUser({ id: `update-input-user-${suffix}` });
        await UserModel.create(user);
        await seedCallLog({ sessionId, userId: user.id });

        const getCallLog = getError
          ? jest.fn().mockRejectedValue(new Error(getError))
          : jest.fn().mockResolvedValue(getResult);
        const connector = buildCallConnector({
          getLogFormatType: jest.fn().mockReturnValue(logFormat),
          getCallLog,
        });
        connectorRegistry.getConnector.mockReturnValue(connector);
        composeCallLog.mockReturnValue(`Composed ${suffix}`);

        const incomingData = buildCallLogUpdateData({ sessionId });
        const result = await logHandler.updateCallLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData,
          hashedAccountId: 'hashed-account',
          isFromSSCL: true,
        });

        expect(result.successful).toBe(true);
        if (expectDetailLookup) {
          expect(getCallLog).toHaveBeenCalledTimes(1);
          expect(composeCallLog).toHaveBeenCalledWith(expect.objectContaining({
            existingBody: expectedExistingBody,
            note: incomingData.note,
            ringSenseSummary: incomingData.ringSenseSummary,
          }));
        } else {
          expect(getCallLog).not.toHaveBeenCalled();
          expect(composeCallLog).not.toHaveBeenCalled();
        }
        expect(connector.updateCallLog).toHaveBeenCalledWith(expect.objectContaining({
          recordingLink: incomingData.recordingLink,
          recordingDownloadLink: incomingData.recordingDownloadLink,
          aiNote: incomingData.aiNote,
          transcript: incomingData.transcript,
          legs: incomingData.legs,
          ringSenseTranscript: incomingData.ringSenseTranscript,
          ringSenseSummary: incomingData.ringSenseSummary,
          ringSenseAIScore: incomingData.ringSenseAIScore,
          ringSenseBulletedSummary: incomingData.ringSenseBulletedSummary,
          ringSenseLink: incomingData.ringSenseLink,
          additionalSubmission: incomingData.additionalSubmission,
          existingCallLogDetails: expectedExistingDetails,
          composedLogDetails: expectDetailLookup ? `Composed ${suffix}` : '',
          hashedAccountId: 'hashed-account',
          isFromSSCL: true,
        }));
      },
    );
  });

  describe('createMessageLog', () => {
    test.each([
      { type: 'SMS', isAsync: false }, { type: 'Fax', isAsync: false },
      { type: 'SMS', isAsync: true }, { type: 'Fax', isAsync: true },
    ])('blocks a stored $type endpoint with isAsync=$isAsync and preserves dispatch semantics', async ({ type, isAsync }) => {
      process.env.NODE_ENV = 'production';
      const originalServer = process.env.APP_SERVER;
      process.env.APP_SERVER = 'https://app.example.com';
      try {
        await UserModel.create({ id: 'private-message-user', platform: 'testCRM', rcAccountId: 'private-message-account', accessToken: 'token', platformAdditionalInfo: {} });
        const incomingData = { logInfo: { messages: [{ id: 'private-message', type, subject: 'Message', direction: 'Outbound', creationTime: new Date() }], correspondents: [{ phoneNumber: '+15550000001' }], conversationId: 'private-conversation', conversationLogId: 'private-log' }, contactId: 'contact', contactName: 'Contact', additionalSubmission: {} };
        await AccountDataModel.create({ rcAccountId: 'private-message-account', platformName: 'private-message-plugin', dataKey: 'pluginData', data: { supportedLogTypes: [type.toLowerCase()], isAsync, endpointUrl: 'https://127.0.0.1/private', tokenSyncUrl: 'https://plugins.example.com/token', jwtToken: 'opaque-token' } });
        const connector = { getAuthType: jest.fn().mockResolvedValue('apiKey'), getBasicAuth: jest.fn().mockReturnValue('credentials'), createMessageLog: jest.fn().mockResolvedValue({ logId: 'private-message-crm-log' }), updateMessageLog: jest.fn() };
        connectorRegistry.getConnector.mockReturnValue(connector);
        axios.post.mockResolvedValue({ data: incomingData, headers: {} });
        const result = await logHandler.createMessageLog({ platform: 'testCRM', userId: 'private-message-user', incomingData });
        expect(axios.post.mock.calls.some(([target]) => target === 'https://127.0.0.1/private')).toBe(false);
        expect(result.successful).toBe(isAsync);
        if (isAsync) {
          expect(connector.createMessageLog).toHaveBeenCalledTimes(1);
          let task;
          for (let attempt = 0; attempt < 20; attempt++) {
            task = await CacheModel.findOne({ where: { cacheKey: 'asyncPluginTask-private-message-plugin' } });
            if (task?.status === 'failed') break;
            await new Promise(setImmediate);
          }
          expect(task.status).toBe('failed');
        } else {
          expect(connector.createMessageLog).not.toHaveBeenCalled();
        }
      } finally {
        if (originalServer === undefined) delete process.env.APP_SERVER;
        else process.env.APP_SERVER = originalServer;
      }
    });

    test('should return warning when no messages to log', async () => {
      // Act
      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: { messages: [] }
        }
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.message).toBe('No message to log.');
    });

    test('should return warning when user not found', async () => {
      // Act
      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'non-existent-user',
        incomingData: {
          logInfo: {
            messages: [{ id: 'msg-1', subject: 'Test', creationTime: new Date() }],
            correspondents: [{ phoneNumber: '+1234567890' }]
          }
        }
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.message).toBe('Contact not found');
    });

    test('should return warning when contact not found', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded')
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [{ id: 'msg-1', subject: 'Test', creationTime: new Date() }],
            correspondents: [{ phoneNumber: '+1234567890' }]
          },
          contactId: null
        }
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.message).toContain('Contact not found for number');
    });

    test('should successfully create message log', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-123',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const incomingData = {
        logInfo: {
          messages: [{ id: 'msg-1', subject: 'Test SMS', direction: 'Outbound', creationTime: new Date() }],
          correspondents: [{ phoneNumber: '+1234567890' }],
          conversationId: 'conv-123',
          conversationLogId: 'conv-log-123'
        },
        contactId: 'contact-123',
        contactType: 'Contact',
        contactName: 'Test Contact',
        additionalSubmission: {}
      };

      // Act
      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logIds).toContain('msg-1');
      expect(mockConnector.createMessageLog).toHaveBeenCalled();

      // Verify message log was saved
      const savedLog = await MessageLogModel.findOne({ where: { id: 'msg-1' } });
      expect(savedLog).not.toBeNull();
      expect(savedLog.thirdPartyLogId).toBe('msg-log-123');
    });

    test('should skip already logged messages', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });

      // Create existing message log with same conversationLogId
      await MessageLogModel.create({
        id: 'msg-1',
        platform: 'testCRM',
        conversationId: 'conv-123',
        conversationLogId: 'conv-log-123',
        thirdPartyLogId: 'existing-log',
        userId: 'test-user-id'
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-new',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn().mockResolvedValue({
          returnMessage: { message: 'Message updated', messageType: 'success', ttl: 2000 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const incomingData = {
        logInfo: {
          messages: [
            { id: 'msg-1', subject: 'Already logged', direction: 'Outbound', creationTime: new Date() },
            { id: 'msg-2', subject: 'New message', direction: 'Outbound', creationTime: new Date() }
          ],
          correspondents: [{ phoneNumber: '+1234567890' }],
          conversationId: 'conv-123',
          conversationLogId: 'conv-log-123'  // Same conversationLogId as existing record
        },
        contactId: 'contact-123',
        contactType: 'Contact',
        additionalSubmission: {}
      };

      // Act
      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData
      });

      // Assert
      expect(result.successful).toBe(true);
      // msg-1 is skipped (already logged), msg-2 uses updateMessageLog because same conversationLogId exists
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(0);
      expect(mockConnector.updateMessageLog).toHaveBeenCalledTimes(1);
    });

    test('should skip messages already logged by another user instead of hitting a key conflict', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });
      await MessageLogModel.create({
        id: 'msg-other-user',
        platform: 'otherCRM',
        conversationId: 'conv-other',
        conversationLogId: 'conv-log-other',
        thirdPartyLogId: 'other-user-log',
        userId: 'other-user-id'
      });
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-new',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [{ id: 'msg-other-user', subject: 'Hi', direction: 'Outbound', creationTime: new Date() }],
            correspondents: [{ phoneNumber: '+1234567890' }],
            conversationId: 'conv-mine',
            conversationLogId: 'conv-log-mine'
          },
          contactId: 'contact-123',
          contactType: 'Contact',
          additionalSubmission: {}
        }
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
      const row = await MessageLogModel.findByPk('msg-other-user');
      expect(row.userId).toBe('other-user-id');
    });

    test('should return a schema-valid no-op result when every message is already logged', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {},
      });
      await MessageLogModel.create({
        id: 'msg-1',
        platform: 'testCRM',
        conversationId: 'conv-123',
        conversationLogId: 'conv-log-123',
        thirdPartyLogId: 'existing-log',
        userId: 'test-user-id',
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn(),
        updateMessageLog: jest.fn(),
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [
              {
                id: 'msg-1',
                subject: 'Already logged',
                direction: 'Outbound',
                creationTime: new Date(),
              },
            ],
            correspondents: [{ phoneNumber: '+1234567890' }],
            conversationId: 'conv-123',
            conversationLogId: 'conv-log-123',
          },
          contactId: 'contact-123',
          contactType: 'Contact',
          additionalSubmission: {},
        },
      });

      expect(result).toEqual(expect.objectContaining({
        successful: true,
        logIds: [],
        returnMessage: null,
      }));
      expect(() => MessageLogResponseSchema.parse(result)).not.toThrow();
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
      expect(mockConnector.updateMessageLog).not.toHaveBeenCalled();
    });

    test('should handle group SMS with contactId suffix for message IDs', async () => {
      // Arrange - group SMS has multiple correspondents
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-group-123',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const incomingData = {
        logInfo: {
          messages: [{ id: 'msg-group-1', subject: 'Group SMS', direction: 'Outbound', creationTime: new Date() }],
          correspondents: [
            { phoneNumber: '+1234567890' },
            { phoneNumber: '+0987654321' }
          ],
          conversationId: 'conv-group-123',
          conversationLogId: 'conv-log-group-123'
        },
        contactId: 'contact-456',
        contactType: 'Contact',
        contactName: 'Primary Contact',
        additionalSubmission: {}
      };

      // Act
      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.logIds).toContain('msg-group-1-contact-456');
      const savedLog = await MessageLogModel.findOne({ where: { id: 'msg-group-1-contact-456' } });
      expect(savedLog).not.toBeNull();
      expect(savedLog.thirdPartyLogId).toBe('msg-log-group-123');
    });

    test('should pass correspondents to createMessageLog when group SMS has different contact names', async () => {
      // Arrange - correspondent in cache with different name
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        platformAdditionalInfo: {}
      });

      await AccountDataModel.create({
        rcAccountId: 'rc-account-123',
        platformName: 'testCRM',
        dataKey: 'contact-+0987654321',
        data: [{ name: 'Other Contact', id: 'contact-789' }]
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-correspondents',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const incomingData = {
        logInfo: {
          messages: [{ id: 'msg-correspondents', subject: 'Group SMS', direction: 'Outbound', creationTime: new Date() }],
          correspondents: [
            { phoneNumber: '+1234567890' },
            { phoneNumber: '+0987654321' }
          ],
          conversationId: 'conv-correspondents',
          conversationLogId: 'conv-log-correspondents'
        },
        contactId: 'contact-456',
        contactType: 'Contact',
        contactName: 'Primary Contact',
        additionalSubmission: {}
      };

      // Act
      await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData
      });

      // Assert - createMessageLog should receive correspondents with different name
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(
        expect.objectContaining({
          correspondents: [[{ name: 'Other Contact', id: 'contact-789' }]]
        })
      );
    });

    test('should not add correspondent when name matches contactName in group SMS', async () => {
      // Arrange - correspondent in cache with same name as contactName
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        platformAdditionalInfo: {}
      });

      await AccountDataModel.create({
        rcAccountId: 'rc-account-123',
        platformName: 'testCRM',
        dataKey: 'contact-+0987654321',
        data: [{ name: 'Primary Contact', id: 'contact-789' }]
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-same-name',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const incomingData = {
        logInfo: {
          messages: [{ id: 'msg-same-name', subject: 'Group SMS', direction: 'Outbound', creationTime: new Date() }],
          correspondents: [
            { phoneNumber: '+1234567890' },
            { phoneNumber: '+0987654321' }
          ],
          conversationId: 'conv-same-name',
          conversationLogId: 'conv-log-same-name'
        },
        contactId: 'contact-456',
        contactType: 'Contact',
        contactName: 'Primary Contact',
        additionalSubmission: {}
      };

      // Act
      await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData
      });

      // Assert - correspondents should be empty when names match
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(
        expect.objectContaining({
          correspondents: []
        })
      );
    });

    test('should use suffixed conversationLogId and conversationId for group SMS', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-suffix',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const incomingData = {
        logInfo: {
          messages: [{ id: 'msg-suffix', subject: 'Group SMS', direction: 'Outbound', creationTime: new Date() }],
          correspondents: [
            { phoneNumber: '+1234567890' },
            { phoneNumber: '+0987654321' }
          ],
          conversationId: 'conv-original',
          conversationLogId: 'conv-log-original'
        },
        contactId: 'contact-999',
        contactType: 'Contact',
        contactName: 'Test Contact',
        additionalSubmission: {}
      };

      // Act
      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData
      });

      // Assert - message log saved with suffixed conversationLogId
      expect(result.successful).toBe(true);
      const savedLog = await MessageLogModel.findOne({ where: { id: 'msg-suffix-contact-999' } });
      expect(savedLog).not.toBeNull();
      expect(savedLog.conversationLogId).toBe('conv-log-original-contact-999');
      expect(savedLog.conversationId).toBe('conv-original-contact-999');
    });

    test('should revoke session when oauth message logging cannot refresh the user', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'expired-token',
        rcAccountId: 'rc-account-123',
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('oauth'),
        getOauthInfo: jest.fn().mockResolvedValue({
          clientId: 'client-id',
          clientSecret: 'client-secret'
        }),
        createMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      oauth.getOAuthApp.mockReturnValue({});
      oauth.checkAndRefreshAccessToken.mockResolvedValue(null);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [{ id: 'msg-oauth-expired', type: 'SMS', creationTime: new Date() }],
            correspondents: [{ phoneNumber: '+15550000001' }],
            conversationId: 'conv-oauth-expired',
            conversationLogId: 'conv-log-oauth-expired'
          },
          contactId: 'contact-oauth',
          contactName: 'OAuth Contact',
          additionalSubmission: {}
        }
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: {
          message: 'User session expired. Please connect again.',
          messageType: 'warning',
          ttl: 5000
        },
        isRevokeUserSession: true
      });
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('should sync async message plugin tokens and persist refreshed plugin credentials', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        userSettings: {
          plugin_smsPlugin: {
            value: {
              config: {
                ignoredLetters: ['x']
              }
            }
          }
        },
        platformAdditionalInfo: {}
      });
      await AccountDataModel.create({
        rcAccountId: 'rc-account-123',
        platformName: 'smsPlugin',
        dataKey: 'pluginData',
        data: {
          name: 'plugin.sms',
          supportedLogTypes: ['sms'],
          isAsync: true,
          endpointUrl: 'https://plugins.example.com/sms',
          tokenSyncUrl: 'https://plugins.example.com/sms/token',
          jwtToken: 'old-plugin-jwt'
        }
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-async-plugin',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      axios.post.mockImplementation((url) => {
        if (url === 'https://plugins.example.com/sms/token') {
          return Promise.resolve({
            headers: {
              'x-refreshed-jwt-token': 'new-plugin-jwt'
            }
          });
        }
        return Promise.resolve({ data: { accepted: true }, headers: {} });
      });

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [{ id: 'msg-async-plugin', type: 'SMS', subject: 'SMS', direction: 'Outbound', creationTime: new Date() }],
            correspondents: [{ phoneNumber: '+15550000001' }],
            conversationId: 'conv-async-plugin',
            conversationLogId: 'conv-log-async-plugin'
          },
          contactId: 'contact-async-plugin',
          contactName: 'Plugin Contact',
          additionalSubmission: {}
        }
      });

      expect(result.successful).toBe(true);
      expect(axios.post).toHaveBeenCalledWith(
        'https://plugins.example.com/sms/token',
        {},
        expect.objectContaining({
          proxy: false,
          headers: {
            Authorization: 'Bearer old-plugin-jwt'
          }
        })
      );
      expect(axios.post).toHaveBeenCalledWith(
        'https://plugins.example.com/sms',
        expect.objectContaining({
          asyncTaskId: expect.any(String),
          callbackUrl: expect.stringContaining('/plugin/async-callback/'),
          data: {
            logInfo: expect.objectContaining({
              logInfo: expect.objectContaining({
                messages: expect.any(Array)
              }),
              contactId: 'contact-async-plugin',
              contactName: 'Plugin Contact',
              additionalSubmission: {}
            }),
          },
          config: {
            ignoredLetters: ['x']
          }
        }),
        expect.objectContaining({
          proxy: false,
          headers: {
            Authorization: 'Bearer new-plugin-jwt'
          }
        })
      );

      const pluginRecord = await AccountDataModel.findOne({
        where: {
          rcAccountId: 'rc-account-123',
          platformName: 'smsPlugin',
          dataKey: 'pluginData'
        }
      });
      expect(pluginRecord.data.jwtToken).toBe('new-plugin-jwt');
    });

    test('should apply sync message plugin logInfo responses before creating the CRM message log', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        platformAdditionalInfo: {}
      });
      await AccountDataModel.create({
        rcAccountId: 'rc-account-123',
        platformName: 'syncSmsPlugin',
        dataKey: 'pluginData',
        data: {
          name: 'plugin.syncSms',
          supportedLogTypes: ['sms'],
          isAsync: false,
          endpointUrl: 'https://plugins.example.com/sync-sms',
          jwtToken: 'sync-plugin-jwt'
        }
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'msg-log-sync-plugin',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      axios.post.mockResolvedValue({
        data: {
          logInfo: {
            messages: [{ id: 'msg-sync-plugin-updated', type: 'SMS', subject: 'Updated', direction: 'Outbound', creationTime: new Date() }],
            correspondents: [{ phoneNumber: '+15550000001' }],
            conversationId: 'conv-sync-plugin',
            conversationLogId: 'conv-log-sync-plugin'
          },
          contactId: 'contact-sync-plugin',
          contactName: 'Updated Contact',
          additionalSubmission: { source: 'plugin' }
        },
        headers: {
          'x-refreshed-jwt-token': 'refreshed-sync-plugin-jwt'
        }
      });

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [{ id: 'msg-sync-plugin-original', type: 'SMS', subject: 'Original', direction: 'Outbound', creationTime: new Date() }],
            correspondents: [{ phoneNumber: '+15550000001' }],
            conversationId: 'conv-original',
            conversationLogId: 'conv-log-original'
          },
          contactId: 'contact-original',
          contactName: 'Original Contact',
          additionalSubmission: {}
        }
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        contactInfo: expect.objectContaining({
          id: 'contact-original',
          name: 'Original Contact'
        }),
        additionalSubmission: {},
        message: expect.objectContaining({
          id: 'msg-sync-plugin-updated'
        })
      }));

      const pluginRecord = await AccountDataModel.findOne({
        where: {
          rcAccountId: 'rc-account-123',
          platformName: 'syncSmsPlugin',
          dataKey: 'pluginData'
        }
      });
      expect(pluginRecord.data.jwtToken).toBe('refreshed-sync-plugin-jwt');
    });

    test('should update an existing shared SMS conversation log', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        timezoneOffset: '+00:00',
        platformAdditionalInfo: {}
      });
      await MessageLogModel.create({
        id: 'shared-conversation-log',
        platform: 'testCRM',
        conversationId: 'shared-conversation',
        thirdPartyLogId: 'existing-crm-log',
        userId: 'test-user-id',
        conversationLogId: 'shared-conversation-log'
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createMessageLog: jest.fn(),
        updateMessageLog: jest.fn().mockResolvedValue({
          returnMessage: { message: 'Conversation updated', messageType: 'success', ttl: 2000 },
          extraDataTracking: { updated: true }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [{ id: 'shared-message-1', type: 'SMS', lastModifiedTime: '2026-06-12T10:05:00.000Z' }],
            entities: [
              {
                recordType: 'AliveMessage',
                direction: 'Inbound',
                from: { name: 'Agent One' },
                creationTime: '2026-06-12T10:00:00.000Z',
                lastModifiedTime: '2026-06-12T10:05:00.000Z',
                subject: 'Hello',
              }
            ],
            correspondents: [{ phoneNumber: '+15550000001' }],
            conversationId: 'shared-conversation',
            conversationLogId: 'shared-conversation-log',
            creationTime: '2026-06-12T10:00:00.000Z',
            owner: { name: 'Owner Agent' }
          },
          contactId: 'contact-shared',
          contactName: 'Shared Contact',
          additionalSubmission: {}
        }
      });

      expect(result.successful).toBe(true);
      expect(result.logIds).toEqual([]);
      expect(mockConnector.updateMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        existingMessageLog: expect.objectContaining({
          thirdPartyLogId: 'existing-crm-log'
        }),
        sharedSMSLogContent: expect.objectContaining({
          subject: 'SMS conversation with Shared Contact',
          body: expect.stringContaining('Conversation summary')
        })
      }));
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('formats a new shared SMS conversation log with the user message log date format', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        timezoneOffset: '0',
        userSettings: {
          messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss' }
        },
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'shared-crm-log',
          returnMessage: { message: 'Conversation logged', messageType: 'success', ttl: 2000 }
        }),
        updateMessageLog: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [{ id: 'shared-format-message-1', type: 'SMS', lastModifiedTime: '2024-01-15T14:30:45.000Z' }],
            entities: [
              {
                recordType: 'AliveMessage',
                direction: 'Inbound',
                from: { name: 'Agent One' },
                creationTime: '2024-01-15T14:30:45.000Z',
                subject: 'Hello',
              }
            ],
            correspondents: [{ phoneNumber: '+15550000001' }],
            conversationId: 'shared-format-conversation',
            conversationLogId: 'shared-format-conversation-log',
            creationTime: '2024-01-15T14:30:45.000Z',
            owner: { name: 'Owner Agent' }
          },
          contactId: 'contact-shared',
          contactName: 'Shared Contact',
          additionalSubmission: {}
        }
      });

      expect(result.successful).toBe(true);
      const { sharedSMSLogContent } = mockConnector.createMessageLog.mock.calls[0][0];
      expect(sharedSMSLogContent.subject).toBe('SMS conversation with Shared Contact');
      expect(sharedSMSLogContent.body).toContain('Started: 15/01/2024 at 14:30:45');
      expect(sharedSMSLogContent.body).toContain('Shared Contact said on 15/01/2024 14:30:45:');
    });

    describe('when a concurrent request saved the message log first', () => {
      function buildUniqueConstraintError() {
        const error = new Error('Validation error');
        error.name = 'SequelizeUniqueConstraintError';
        return error;
      }

      async function logConversation({ ownerName }: { ownerName?: string } = {}) {
        await UserModel.create({
          id: 'test-user-id',
          platform: 'testCRM',
          accessToken: 'test-token',
          rcAccountId: 'rc-account-123',
          timezoneOffset: '+00:00',
          platformAdditionalInfo: {}
        });
        const mockConnector = {
          getAuthType: jest.fn().mockResolvedValue('apiKey'),
          getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
          getLogFormatType: jest.fn().mockReturnValue('text/plain'),
          createMessageLog: jest.fn().mockResolvedValue({
            logId: 'duplicate-crm-log',
            returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 },
            extraDataTracking: {}
          }),
          updateMessageLog: jest.fn()
        };
        connectorRegistry.getConnector.mockReturnValue(mockConnector);
        return logHandler.createMessageLog({
          platform: 'testCRM',
          userId: 'test-user-id',
          incomingData: {
            logInfo: {
              messages: [{ id: 'race-message-1', type: 'SMS', direction: 'Inbound', creationTime: '2026-06-12T10:00:00.000Z', lastModifiedTime: '2026-06-12T10:05:00.000Z' }],
              entities: [],
              correspondents: [{ phoneNumber: '+15550000001' }],
              conversationId: 'race-conversation',
              conversationLogId: 'race-conversation-log',
              creationTime: '2026-06-12T10:00:00.000Z',
              ...(ownerName ? { owner: { name: ownerName } } : {})
            },
            contactId: 'contact-race',
            contactName: 'Race Contact',
            additionalSubmission: {}
          }
        });
      }

      test('counts the message as logged instead of failing', async () => {
        jest.spyOn(MessageLogModel, 'create').mockRejectedValueOnce(buildUniqueConstraintError());

        const result = await logConversation();

        expect(result.successful).toBe(true);
        expect(result.logIds).toEqual(['race-message-1']);
      });

      test('counts a shared SMS conversation as logged instead of failing', async () => {
        jest.spyOn(MessageLogModel, 'create').mockRejectedValueOnce(buildUniqueConstraintError());

        const result = await logConversation({ ownerName: 'Owner Agent' });

        expect(result.successful).toBe(true);
        expect(result.logIds).toEqual(['race-conversation-log']);
      });

      test('still reports other shared SMS persistence errors', async () => {
        jest.spyOn(MessageLogModel, 'create').mockRejectedValueOnce(new Error('Connection lost'));

        const result = await logConversation({ ownerName: 'Owner Agent' });

        expect(result.successful).toBe(false);
        expect(result.returnMessage).toEqual(expect.objectContaining({ messageType: 'warning' }));
      });
    });

    test('does not update a shared SMS entry that belongs to another CRM', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        rcAccountId: 'rc-account-123',
        timezoneOffset: '+00:00',
        platformAdditionalInfo: {}
      });
      await MessageLogModel.create({
        id: 'shared-conversation-log',
        platform: 'otherCRM',
        conversationId: 'shared-conversation',
        thirdPartyLogId: 'other-crm-log',
        userId: 'other-user-id',
        conversationLogId: 'shared-conversation-log'
      });
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createMessageLog: jest.fn(),
        updateMessageLog: jest.fn(),
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: {
          logInfo: {
            messages: [{ id: 'shared-message-1', type: 'SMS', lastModifiedTime: '2026-06-12T10:05:00.000Z' }],
            entities: [],
            correspondents: [{ phoneNumber: '+15550000001' }],
            conversationId: 'shared-conversation',
            conversationLogId: 'shared-conversation-log',
            creationTime: '2026-06-12T10:00:00.000Z',
            owner: { name: 'Owner Agent' }
          },
          contactId: 'contact-shared',
          contactName: 'Shared Contact',
          additionalSubmission: {}
        }
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: {
          message: 'This conversation is already logged to another CRM.',
          messageType: 'warning',
          ttl: 3000
        }
      });
      expect(mockConnector.updateMessageLog).not.toHaveBeenCalled();
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('a second user updates the shared SMS entry instead of creating another one', async () => {
      await UserModel.bulkCreate([
        {
          id: 'shared-user-1',
          platform: 'testCRM',
          accessToken: 'test-token',
          rcAccountId: 'rc-account-123',
          timezoneOffset: '+00:00',
          platformAdditionalInfo: {}
        },
        {
          id: 'shared-user-2',
          platform: 'testCRM',
          accessToken: 'test-token',
          rcAccountId: 'rc-account-123',
          timezoneOffset: '+00:00',
          platformAdditionalInfo: {}
        }
      ]);
      await MessageLogModel.create({
        id: 'shared-conversation-log',
        platform: 'testCRM',
        conversationId: 'shared-conversation',
        thirdPartyLogId: 'existing-crm-log',
        userId: 'shared-user-1',
        conversationLogId: 'shared-conversation-log'
      });
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createMessageLog: jest.fn(),
        updateMessageLog: jest.fn().mockResolvedValue({
          returnMessage: { message: 'Conversation updated', messageType: 'success', ttl: 2000 },
          extraDataTracking: {}
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'shared-user-2',
        incomingData: {
          logInfo: {
            messages: [{ id: 'shared-message-2', type: 'SMS', lastModifiedTime: '2026-06-12T10:05:00.000Z' }],
            correspondents: [{ phoneNumber: '+15550000001' }],
            conversationId: 'shared-conversation',
            conversationLogId: 'shared-conversation-log',
            creationTime: '2026-06-12T10:00:00.000Z',
            owner: { name: 'Owner Agent' }
          },
          contactId: 'contact-shared',
          contactName: 'Shared Contact',
          additionalSubmission: {}
        }
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
      expect(mockConnector.updateMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        existingMessageLog: expect.objectContaining({ thirdPartyLogId: 'existing-crm-log' })
      }));
    });

    test.each<[any]>(rcMessageMediaCases as [any][])(
      '$label',
      async ({ label, rawMessage, acMessage, logInfoOverrides, expectedDerivedMediaFields }) => {
        const suffix = label.replace(/\W+/g, '-').toLowerCase();
        const userId = `rc-media-user-${suffix}`;
        await UserModel.create({
          id: userId,
          platform: 'testCRM',
          accessToken: 'test-token',
          rcAccountId: 'rc-account-123',
          platformAdditionalInfo: {},
        });

        const mockConnector = {
          getAuthType: jest.fn().mockResolvedValue('apiKey'),
          getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
          createMessageLog: jest.fn().mockResolvedValue({
            logId: `provider-${suffix}`,
            returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 },
            extraDataTracking: {},
          }),
          updateMessageLog: jest.fn(),
        };
        connectorRegistry.getConnector.mockReturnValue(mockConnector);

        const contactParty = acMessage.direction === 'Inbound' ? acMessage.from : acMessage.to[0];
        const result = await logHandler.createMessageLog({
          platform: 'testCRM',
          userId,
          incomingData: buildMessageIncomingData({
            contactId: `rc-media-contact-${suffix}`,
            contactName: contactParty.name || 'Media Contact',
            logInfo: {
              conversationId: acMessage.conversationId || `rc-media-conversation-${suffix}`,
              conversationLogId: `rc-media-conversation-log-${suffix}`,
              correspondents: [{
                phoneNumber: contactParty.phoneNumber,
                name: contactParty.name,
              }],
              messages: [acMessage],
              ...logInfoOverrides,
            },
          }),
        });

        expect(result.successful).toBe(true);
        expect(rawMessage.attachments.every((attachment) => attachment.link === undefined)).toBe(true);
        expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
          message: acMessage,
          ...expectedDerivedMediaFields,
        }));
      },
    );
  });

  describe('createMessageLog (selective single-entry)', () => {
    async function seedUser() {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        rcAccountId: 'rc-account-1',
        accessToken: 'test-token',
        timezoneOffset: '+00:00',
        platformAdditionalInfo: {},
      });
    }

    function buildSelectiveConnector() {
      return {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'crm-entry-1',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 },
        }),
        updateMessageLog: jest.fn().mockResolvedValue({
          returnMessage: { message: 'Message updated', messageType: 'success', ttl: 2000 },
        }),
      };
    }

    // Real SQLite queries run on the libuv thread pool, so under full-suite load
    // they can outlast a fixed number of event-loop ticks. Poll by elapsed time.
    async function waitForCondition(condition: () => boolean, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (!condition() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(condition()).toBe(true);
    }

    function buildIncomingData(selectedMessageIds) {
      return {
        selectedMessageIds,
        logInfo: {
          messages: [
            { id: 'msg-1', subject: 'First', direction: 'Outbound', creationTime: '2024-01-01T10:00:00Z' },
            { id: 'msg-2', subject: 'Second', direction: 'Inbound', creationTime: '2024-01-01T11:00:00Z' },
            { id: 'msg-3', subject: 'Third', direction: 'Outbound', creationTime: '2024-01-02T09:00:00Z' },
          ],
          correspondents: [{ phoneNumber: '+1234567890' }],
          conversationId: 'conv-123',
          conversationLogId: 'conv-log-123',
          customSubject: undefined as string | undefined,
        },
        contactId: 'contact-123',
        contactType: 'Contact',
        contactName: 'Test Contact',
        additionalSubmission: {},
      };
    }

    test('logs selected messages as a single CRM entry and returns a per-message mapping', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      const bulkCreateSpy = jest.spyOn(MessageLogModel, 'bulkCreate');

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1', 'msg-3']),
      });

      expect(result.successful).toBe(true);
      // All selected messages are composed into ONE createMessageLog call.
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(1);
      expect(mockConnector.updateMessageLog).not.toHaveBeenCalled();
      // The composed note is passed as shared-SMS content (subject + body).
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        messages: [
          expect.objectContaining({ id: 'msg-1' }),
          expect.objectContaining({ id: 'msg-3' }),
        ],
        sharedSMSLogContent: expect.objectContaining({
          subject: 'SMS conversation with Test Contact - 2024-01-01 10:00:00 AM',
          body: expect.stringContaining('First'),
        }),
      }));
      // Per-message mapping points every selected message at the same CRM record.
      expect(result.logId).toBe('crm-entry-1');
      expect(result.messageLogs).toEqual({ 'msg-1': 'crm-entry-1', 'msg-3': 'crm-entry-1' });
      // Rows are claimed before the CRM write, then pointed at the CRM record.
      expect(bulkCreateSpy).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ id: 'msg-1', thirdPartyLogId: '__pending__', contactId: 'contact-123' }),
        expect.objectContaining({ id: 'msg-3', thirdPartyLogId: '__pending__', contactId: 'contact-123' }),
      ]));
      expect(bulkCreateSpy.mock.invocationCallOrder[0])
        .toBeLessThan(mockConnector.createMessageLog.mock.invocationCallOrder[0]);

      // Selected-message mappings are persisted in the same table as the
      // existing message-log duplicate detection.
      const messageRows = await MessageLogModel.findAll({ where: { conversationId: 'conv-123' } });
      expect(messageRows.map((a) => a.id).sort()).toEqual(['msg-1', 'msg-3']);
      expect(messageRows.every((a) => a.thirdPartyLogId === 'crm-entry-1')).toBe(true);
      expect(messageRows.every((a) => a.contactId === 'contact-123')).toBe(true);
    });

    test.each([
      ['the configured message log date format', { messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss' } }, 'SMS conversation with Test Contact - 02/01/2024 09:00:00', 'Started: 02/01/2024 at 09:00:00', 'said on 02/01/2024 09:00:00:'],
      ['the default format when the setting is default', { messageLogDateFormat: { value: 'default' } }, 'SMS conversation with Test Contact - 2024-01-02 09:00:00 AM', 'Started: 2024-01-02 at 09:00:00 AM', 'said on 2024-01-02 09:00:00 AM:'],
    ])('composes the selected-message entry with %s', async (_label, userSettings, subject, startedLine, entryTime) => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        rcAccountId: 'rc-account-1',
        accessToken: 'test-token',
        timezoneOffset: '+00:00',
        userSettings,
        platformAdditionalInfo: {},
      });
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-3']),
      });

      expect(result.successful).toBe(true);
      const { sharedSMSLogContent } = mockConnector.createMessageLog.mock.calls[0][0];
      expect(sharedSMSLogContent.subject).toBe(subject);
      expect(sharedSMSLogContent.body).toContain(startedLine);
      expect(sharedSMSLogContent.body).toContain(entryTime);
    });

    test('logs the selection for a platform whose manifest has no selected-message flag', async () => {
      await seedUser();
      connectorRegistry.getManifest.mockReturnValue({
        platforms: { testCRM: {} },
      });
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result.successful).toBe(true);
      expect(result.messageLogs).toEqual({ 'msg-1': 'crm-entry-1' });
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(1);
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        messages: [expect.objectContaining({ id: 'msg-1' })],
      }));
    });

    test('uses the whole-conversation path when selectedMessageIds is empty', async () => {
      await seedUser();
      connectorRegistry.getManifest.mockReturnValue({
        platforms: { testCRM: {} },
      });
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData([]),
      });

      expect(result.successful).toBe(true);
      expect(result.messageLogs).toBeUndefined();
      expect(mockConnector.createMessageLog.mock.calls[0][0].messages).toBeUndefined();
    });

    test.each([
      ['a non-array value', 'msg-1'],
      ['a blank id', ['msg-1', '  ']],
      ['an object id', [{ id: 'msg-1' }]],
      ['too many ids', Array.from({ length: 1001 }, (_v, i) => `msg-${i}`)],
    ])('rejects selectedMessageIds with %s', async (_label, selectedMessageIds) => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(selectedMessageIds),
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: {
          message: 'Invalid message selection.',
          messageType: 'warning',
          ttl: 3000,
        },
      });
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('returns a warning instead of throwing when logInfo.messages is missing', async () => {
      const incomingData: any = buildIncomingData(['msg-1']);
      delete incomingData.logInfo.messages;

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: { message: 'No message to log.', messageType: 'warning', ttl: 3000 },
      });
    });

    test('a later normal log for the same day does not append to the selected entry', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      mockConnector.createMessageLog
        .mockResolvedValueOnce({ logId: 'crm-entry-1', returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 } })
        .mockResolvedValueOnce({ logId: 'daily-entry-1', returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 } });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const selectedResult = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });
      expect(selectedResult.successful).toBe(true);
      const selectedRow = await MessageLogModel.findByPk('msg-1');
      expect(selectedRow.conversationLogId).toBeNull();
      expect(selectedRow.thirdPartyLogId).toBe('crm-entry-1');

      const normalIncomingData: any = buildIncomingData(undefined);
      delete normalIncomingData.selectedMessageIds;
      normalIncomingData.logInfo.messages = normalIncomingData.logInfo.messages.slice(0, 2);
      const normalResult = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: normalIncomingData,
      });

      expect(normalResult.successful).toBe(true);
      expect(mockConnector.updateMessageLog).not.toHaveBeenCalled();
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(2);
      expect(mockConnector.createMessageLog).toHaveBeenLastCalledWith(expect.objectContaining({
        message: expect.objectContaining({ id: 'msg-2' }),
      }));
      const dailyRow = await MessageLogModel.findByPk('msg-2');
      expect(dailyRow.thirdPartyLogId).toBe('daily-entry-1');
      expect(dailyRow.conversationLogId).toBe('conv-log-123');
    });

    test('formats the selected entry subject in the user timezone when the offset is stored as hours', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        rcAccountId: 'rc-account-1',
        accessToken: 'test-token',
        timezoneOffset: '-4',
        platformAdditionalInfo: {},
      });
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        sharedSMSLogContent: expect.objectContaining({
          subject: 'SMS conversation with Test Contact - 2024-01-01 06:00:00 AM',
        }),
      }));
    });

    test('does not throw when a selected log has no correspondents', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      const incomingData = buildIncomingData(['msg-1']);
      delete incomingData.logInfo.correspondents;

      await expect(logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
      })).resolves.toMatchObject({ successful: true, logId: 'crm-entry-1' });
    });

    test('returns a warning when none of the selected ids exist in the conversation', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['missing-message']),
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: {
          message: 'No selected message to log.',
          messageType: 'warning',
          ttl: 3000,
        },
      });
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('includes resolved group correspondents in the selected-message entry', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      await AccountDataModel.create({
        rcAccountId: 'rc-account-1',
        platformName: 'testCRM',
        dataKey: 'contact-+19876543210',
        data: [{ id: 'contact-456', name: 'Other Contact' }],
      });
      const incomingData = buildIncomingData(['msg-1']);
      incomingData.logInfo.correspondents = [
        { phoneNumber: '+1234567890' },
        { phoneNumber: '+19876543210' },
      ];

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        correspondents: [[{ id: 'contact-456', name: 'Other Contact' }]],
      }));
    });

    test('uses logInfo.customSubject as the CRM entry title', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      const incomingData = buildIncomingData(['msg-1', 'msg-3']);
      incomingData.logInfo.customSubject = 'Updated  title - SMS conversation with Testsushil Labsaccount - 08/21/2026 07:28 AM';

      await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
      });

      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        sharedSMSLogContent: expect.objectContaining({
          subject: 'Updated  title - SMS conversation with Testsushil Labsaccount - 08/21/2026 07:28 AM',
        }),
      }));
    });

    test('composes selected message body oldest first when incoming messages are newest first', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      const incomingData = buildIncomingData(['msg-3', 'msg-2', 'msg-1']);
      incomingData.logInfo.messages = [...incomingData.logInfo.messages].reverse();

      await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
      });

      const body = mockConnector.createMessageLog.mock.calls[0][0].sharedSMSLogContent.body;
      expect(body.indexOf('First')).toBeLessThan(body.indexOf('Second'));
      expect(body.indexOf('Second')).toBeLessThan(body.indexOf('Third'));
    });

    test('normalizes a numeric connector logId to a string', async () => {
      await seedUser();
      // Some connectors (e.g. clio) return a numeric logId; downstream callers
      // and the DB column expect a string.
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 12345,
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 },
        }),
        updateMessageLog: jest.fn(),
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1', 'msg-3']),
      });

      expect(result.successful).toBe(true);
      // Single composed call; no per-message appends.
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(1);
      expect(mockConnector.updateMessageLog).not.toHaveBeenCalled();
      // Stored/returned as strings.
      expect(result.messageLogs).toEqual({ 'msg-1': '12345', 'msg-3': '12345' });
      const messageRows = await MessageLogModel.findAll({ where: { conversationId: 'conv-123' } });
      expect(messageRows.every((a) => a.thirdPartyLogId === '12345')).toBe(true);
    });

    test('skips messages that are already logged and reports a no-op', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      await MessageLogModel.create({
        id: 'msg-1',
        conversationId: 'conv-123',
        conversationLogId: 'conv-log-123',
        thirdPartyLogId: 'crm-existing',
        userId: 'test-user-id',
        platform: 'testCRM',
      });

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
      expect(result.messageLogs).toEqual({ 'msg-1': 'crm-existing' });
    });

    test('skips messages logged by another user without exposing their CRM log id', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      await MessageLogModel.create({
        id: 'msg-1',
        conversationId: 'conv-123',
        conversationLogId: 'conv-log-123',
        thirdPartyLogId: 'other-user-crm-log',
        userId: 'other-user-id',
        platform: 'otherCRM',
      });

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1', 'msg-3']),
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(1);
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        messages: [expect.objectContaining({ id: 'msg-3' })],
      }));
      expect(result.messageLogs).toEqual({ 'msg-3': 'crm-entry-1' });
      expect(result.returnMessage).toEqual(expect.objectContaining({
        messageType: 'warning',
        message: expect.stringContaining('already logged by another user or CRM'),
      }));
      const otherUserRow = await MessageLogModel.findByPk('msg-1');
      expect(otherUserRow.userId).toBe('other-user-id');
      expect(otherUserRow.thirdPartyLogId).toBe('other-user-crm-log');
    });

    test('reports a warning no-op when every selected message was logged by another user', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      await MessageLogModel.create({
        id: 'msg-1',
        conversationId: 'conv-123',
        thirdPartyLogId: 'other-user-crm-log',
        userId: 'other-user-id',
        platform: 'testCRM',
      });

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
      expect(result.messageLogs).toEqual({});
      expect(result.returnMessage.messageType).toBe('warning');
    });

    test('returns a database warning when existing selected-message logs cannot be read', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      jest.spyOn(MessageLogModel, 'findAll').mockRejectedValueOnce(new Error('message log lookup failed'));

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: {
          message: 'Database operation failed',
          messageType: 'warning',
          ttl: 5000,
        },
      });
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('uses connector log format when composing the selected-message entry', async () => {
      await seedUser();
      const mockConnector = {
        ...buildSelectiveConnector(),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result.successful).toBe(true);
      expect(mockConnector.getLogFormatType).toHaveBeenCalledWith('testCRM', null);
      expect(mockConnector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        sharedSMSLogContent: expect.objectContaining({
          body: expect.stringContaining('First'),
        }),
      }));
    });

    test('returns a default warning when selected messages are created without a CRM log id', async () => {
      await seedUser();
      const mockConnector = {
        ...buildSelectiveConnector(),
        createMessageLog: jest.fn().mockResolvedValue({
          extraDataTracking: { providerRequestId: 'request-without-log-id' },
        }),
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: {
          message: 'Failed to log selected messages.',
          messageType: 'warning',
          ttl: 3000,
        },
        extraDataTracking: { providerRequestId: 'request-without-log-id' },
      });
      const messageRows = await MessageLogModel.findAll({ where: { conversationId: 'conv-123' } });
      expect(messageRows.length).toBe(0);
    });

    const databaseWarning = {
      successful: false,
      returnMessage: {
        message: 'Database operation failed',
        messageType: 'warning',
        ttl: 5000,
      },
    };
    const inProgressWarning = {
      successful: false,
      returnMessage: {
        message: 'These messages are already being logged. Please try again shortly.',
        messageType: 'warning',
        ttl: 3000,
      },
    };

    test('does not write to the CRM when selected messages cannot be claimed', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      jest.spyOn(MessageLogModel, 'bulkCreate').mockRejectedValueOnce(new Error('message log save failed'));

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result).toEqual(databaseWarning);
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('returns a database warning when the claimed rows cannot be pointed at the CRM entry', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      jest.spyOn(MessageLogModel, 'update').mockRejectedValueOnce(new Error('message log update failed'));

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result).toEqual(databaseWarning);
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(1);
    });

    test('creates only one CRM entry for concurrent submissions of the same selection', async () => {
      await seedUser();
      let releaseCrm: (value: unknown) => void = () => {};
      const mockConnector = {
        ...buildSelectiveConnector(),
        createMessageLog: jest.fn().mockImplementation(() => new Promise((resolve) => {
          releaseCrm = resolve;
        })),
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const first = logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1', 'msg-3']),
      });
      await waitForCondition(() => mockConnector.createMessageLog.mock.calls.length === 1);

      const second = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1', 'msg-3']),
      });
      expect(second).toEqual(inProgressWarning);

      releaseCrm({ logId: 'crm-entry-1', returnMessage: { message: 'Message logged', messageType: 'success', ttl: 2000 } });
      await expect(first).resolves.toMatchObject({
        successful: true,
        messageLogs: { 'msg-1': 'crm-entry-1', 'msg-3': 'crm-entry-1' },
      });
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(1);
    });

    test('reports in-progress when another request claims the rows between lookup and insert', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      const conflict = new Error('Validation error');
      conflict.name = 'SequelizeUniqueConstraintError';
      jest.spyOn(MessageLogModel, 'bulkCreate').mockRejectedValueOnce(conflict);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result).toEqual(inProgressWarning);
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('takes over a claim that is older than the pending timeout', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      await MessageLogModel.create({
        id: 'msg-1',
        conversationId: 'conv-123',
        thirdPartyLogId: '__pending__',
        userId: 'test-user-id',
        platform: 'testCRM',
      });
      const abandonedAt = new Date(Date.now() - 10 * 60 * 1000);
      await MessageLogModel.sequelize.query(
        'UPDATE "messageLogs" SET "updatedAt" = :abandonedAt WHERE "id" = :id',
        { replacements: { abandonedAt, id: 'msg-1' } },
      );

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result).toMatchObject({ successful: true, messageLogs: { 'msg-1': 'crm-entry-1' } });
      expect(mockConnector.createMessageLog).toHaveBeenCalledTimes(1);
      expect((await MessageLogModel.findByPk('msg-1')).thirdPartyLogId).toBe('crm-entry-1');
    });

    test.each([
      ['returns no log id', (connector) => connector.createMessageLog.mockResolvedValue({})],
      ['throws', (connector) => connector.createMessageLog.mockRejectedValue(new Error('CRM down'))],
    ])('releases the claim when the CRM write %s so the user can retry', async (_label, arrange) => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      arrange(mockConnector);
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result.successful).toBe(false);
      expect(await MessageLogModel.findByPk('msg-1')).toBeNull();
    });

    test('still reports the CRM failure when releasing the claim fails', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      mockConnector.createMessageLog.mockResolvedValue({});
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      jest.spyOn(MessageLogModel, 'destroy').mockRejectedValueOnce(new Error('DB down'));

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result.successful).toBe(false);
      expect((await MessageLogModel.findByPk('msg-1')).thirdPartyLogId).toBe('__pending__');
    });

    test('does not write to the CRM when an abandoned claim cannot be released', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      await MessageLogModel.create({
        id: 'msg-1',
        conversationId: 'conv-123',
        thirdPartyLogId: '__pending__',
        userId: 'test-user-id',
        platform: 'testCRM',
      });
      await MessageLogModel.sequelize.query(
        'UPDATE "messageLogs" SET "updatedAt" = :abandonedAt WHERE "id" = :id',
        { replacements: { abandonedAt: new Date(Date.now() - 10 * 60 * 1000), id: 'msg-1' } },
      );
      jest.spyOn(MessageLogModel, 'destroy').mockRejectedValueOnce(new Error('DB down'));

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result.successful).toBe(false);
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });

    test('uses the claim creation time when its update time is missing', async () => {
      await seedUser();
      const mockConnector = buildSelectiveConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      jest.spyOn(MessageLogModel, 'findAll').mockResolvedValueOnce([{
        id: 'msg-1',
        thirdPartyLogId: '__pending__',
        userId: 'test-user-id',
        platform: 'testCRM',
        updatedAt: null,
        createdAt: new Date(),
      }]);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData: buildIncomingData(['msg-1']),
      });

      expect(result).toEqual(inProgressWarning);
      expect(mockConnector.createMessageLog).not.toHaveBeenCalled();
    });
  });

  describe('getMessageLog', () => {
    async function seedUserAndMessageLogs() {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        rcAccountId: 'rc-account-1',
        accessToken: 'test-token',
        platformAdditionalInfo: {},
      });
      await MessageLogModel.bulkCreate([
        { id: 'msg-1', conversationId: 'conv-123', conversationLogId: 'c-1', thirdPartyLogId: 'crm-1', contactId: 'contact-1', userId: 'test-user-id', platform: 'testCRM' },
        { id: 'msg-2', conversationId: 'conv-123', conversationLogId: 'c-1', thirdPartyLogId: 'crm-1', contactId: 'contact-1', userId: 'test-user-id', platform: 'testCRM' },
      ]);
    }

    test('returns matched/unmatched status for the requested message id array', async () => {
      await seedUserAndMessageLogs();

      const result = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
        conversationId: 'conv-123',
        messageIds: ['msg-1', 'msg-2', 'msg-unknown'],
      });

      expect(result.successful).toBe(true);
      expect(result.logs).toEqual([
        { messageId: 'msg-1', matched: true, logId: 'crm-1', contactId: 'contact-1' },
        { messageId: 'msg-2', matched: true, logId: 'crm-1', contactId: 'contact-1' },
        { messageId: 'msg-unknown', matched: false },
      ]);
      expect(result.messageLogs).toEqual({ 'msg-1': 'crm-1', 'msg-2': 'crm-1' });
    });

    test('returns all logged messages for a conversation when no ids are provided', async () => {
      await seedUserAndMessageLogs();

      const result = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
        conversationId: 'conv-123',
      });

      expect(result.successful).toBe(true);
      expect(result.logs.map((l) => l.messageId).sort()).toEqual(['msg-1', 'msg-2']);
    });

    test('does not report messages whose CRM entry is still being written as logged', async () => {
      await seedUserAndMessageLogs();
      await MessageLogModel.create({
        id: 'msg-pending',
        conversationId: 'conv-123',
        thirdPartyLogId: '__pending__',
        userId: 'test-user-id',
        platform: 'testCRM',
      });

      const byId = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
        conversationId: 'conv-123',
        messageIds: ['msg-pending'],
      });
      const byConversation = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
        conversationId: 'conv-123',
      });

      expect(byId.logs).toEqual([{ messageId: 'msg-pending', matched: false }]);
      expect(byConversation.logs.map((l) => l.messageId).sort()).toEqual(['msg-1', 'msg-2']);
    });

    test('can look up selected message ids without a conversation id', async () => {
      await seedUserAndMessageLogs();

      const result = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
        messageIds: ['msg-1', 'msg-unknown'],
      });

      expect(result.successful).toBe(true);
      expect(result.logs).toEqual([
        { messageId: 'msg-1', matched: true, logId: 'crm-1', contactId: 'contact-1' },
        { messageId: 'msg-unknown', matched: false },
      ]);
    });

    test('fails when neither conversationId nor messageIds are provided', async () => {
      await seedUserAndMessageLogs();

      const result = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
      });
      const emptyArrayResult = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
        messageIds: [],
      });

      expect(result.successful).toBe(false);
      expect(emptyArrayResult.successful).toBe(false);
    });

    test('returns a database warning when message log lookup fails', async () => {
      await seedUserAndMessageLogs();
      jest.spyOn(MessageLogModel, 'findAll').mockRejectedValueOnce(new Error('message log lookup failed'));

      const result = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
        conversationId: 'conv-123',
        messageIds: ['msg-1'],
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: {
          message: 'Database operation failed',
          messageType: 'warning',
          ttl: 5000,
        },
      });
    });

    test('returns contact-not-found when the user is missing', async () => {
      const result = await logHandler.getMessageLog({
        userId: 'missing-user-id',
        platform: 'testCRM',
        conversationId: 'conv-123',
        messageIds: ['msg-1'],
      });

      expect(result).toEqual({
        successful: false,
        returnMessage: {
          message: 'User not found',
          messageType: 'warning',
          ttl: 3000,
        },
      });
    });

    test('maps unexpected getMessageLog failures through the API error handler', async () => {
      jest.spyOn(UserModel, 'findByPk').mockRejectedValueOnce(new Error('unexpected user lookup failure'));

      const result = await logHandler.getMessageLog({
        userId: 'test-user-id',
        platform: 'testCRM',
        conversationId: 'conv-123',
        messageIds: ['msg-1'],
      });

      expect(result).toMatchObject({
        successful: false,
        returnMessage: {
          message: 'Error performing getMessageLog',
          messageType: 'warning',
          ttl: 5000,
        },
        extraDataTracking: {
          statusCode: 'unknown',
        },
      });
    });
  });

  describe('message logging data matrix', () => {
    function buildMessageConnector(overrides = {}) {
      return {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('encoded-message-key'),
        getOauthInfo: jest.fn().mockResolvedValue({ tokenUrl: 'https://auth.example.test/token' }),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'provider-message-log',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 3000 },
          extraDataTracking: {},
        }),
        updateMessageLog: jest.fn().mockResolvedValue({
          returnMessage: { message: 'Message updated', messageType: 'success', ttl: 3000 },
          extraDataTracking: {},
        }),
        ...overrides,
      };
    }

    function buildRcMessageIncomingData(message, label) {
      const suffix = label.replace(/\W+/g, '-').toLowerCase();
      const contactId = `rc-message-contact-${suffix}`;
      const correspondentParties = message.direction === 'Inbound'
        ? [message.from]
        : message.to;
      const correspondents = correspondentParties.map((party) => ({
        phoneNumber: party.phoneNumber,
        name: party.name,
      }));

      return {
        contactId,
        isGroup: correspondents.length > 1,
        incomingData: buildMessageIncomingData({
          contactId,
          logInfo: {
            conversationId: message.conversationId || message.conversation?.id,
            conversationLogId: `rc-message-conversation-${suffix}`,
            correspondents,
            messages: [message],
            rcAccessToken: 'rc-message-access-token',
          },
        }),
      };
    }

    test.each<[any]>(rcMessageFormatCases as [any][])(
      'Create preserves the RingCentral Message Store payload for $label',
      async ({ label, message }) => {
        const suffix = label.replace(/\W+/g, '-').toLowerCase();
        const user = buildMessageLogUser({ id: `rc-message-user-${suffix}` });
        const rawMessage = cloneRingCentralMessageRecord(message);
        const { contactId, isGroup, incomingData } = buildRcMessageIncomingData(rawMessage, label);
        const expectedMessage = cloneRingCentralMessageRecord(rawMessage);
        if (isGroup) {
          expectedMessage.id = `${expectedMessage.id}-${contactId}`;
        }
        await UserModel.create(user);

        const connector = buildMessageConnector({
          createMessageLog: jest.fn().mockResolvedValue({
            logId: `provider-${suffix}`,
            returnMessage: { message: 'Message logged', messageType: 'success', ttl: 3000 },
            extraDataTracking: {},
          }),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);

        const result = await logHandler.createMessageLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData,
        });

        expect(result).toMatchObject({
          successful: true,
          logIds: [String(expectedMessage.id)],
        });
        const createParams = connector.createMessageLog.mock.calls[0][0];
        expect(createParams.message).toEqual(expectedMessage);
        expect(message).toEqual(rawMessage);

        const imageAttachment = rawMessage.attachments?.find(
          (attachment) => attachment.type === 'MmsAttachment'
            && attachment.contentType.startsWith('image/'),
        );
        const videoAttachment = rawMessage.attachments?.find(
          (attachment) => attachment.type === 'MmsAttachment'
            && attachment.contentType.startsWith('video/'),
        );
        if (imageAttachment) {
          expect(createParams).toMatchObject({
            imageLink: expect.stringContaining(encodeURIComponent(imageAttachment.uri)),
            imageDownloadLink: `${imageAttachment.uri}?access_token=rc-message-access-token`,
            imageContentType: imageAttachment.contentType,
          });
        }
        if (videoAttachment) {
          expect(createParams.videoLink).toEqual(
            expect.stringContaining(encodeURIComponent(videoAttachment.uri)),
          );
        }
      },
    );

    test.each<[any]>(rcMessageStatusCases as [any][])(
      'Create forwards RingCentral message status $label',
      async ({ label, message }) => {
        const suffix = label.replace(/\W+/g, '-').toLowerCase();
        const user = buildMessageLogUser({ id: `rc-status-user-${suffix}` });
        const { incomingData } = buildRcMessageIncomingData(message, `status-${label}`);
        await UserModel.create(user);

        const connector = buildMessageConnector({
          createMessageLog: jest.fn().mockResolvedValue({
            logId: `provider-status-${suffix}`,
            returnMessage: { message: 'Message logged', messageType: 'success', ttl: 3000 },
            extraDataTracking: {},
          }),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);

        const result = await logHandler.createMessageLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData,
        });

        expect(result.successful).toBe(true);
        expect(connector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
          message: expect.objectContaining({
            direction: message.direction,
            messageStatus: message.messageStatus,
          }),
        }));
      },
    );

    test.each<[any]>(messageLogLifecycleCases as [any][])(
      '$label',
      async ({
        incomingOverrides,
        seedLogs,
        expectedOperation,
        expectedLogIds,
        expectedPersistedId,
        providerLogId,
        isShared,
      }) => {
        const user = buildMessageLogUser();
        await UserModel.create(user);
        if (seedLogs.length) {
          await MessageLogModel.bulkCreate(seedLogs);
        }

        const connector = buildMessageConnector({
          createMessageLog: jest.fn().mockResolvedValue({
            logId: providerLogId,
            returnMessage: { message: 'Message logged', messageType: 'success', ttl: 3000 },
            extraDataTracking: {},
          }),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);

        const result = await logHandler.createMessageLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData: buildMessageIncomingData(incomingOverrides),
        });

        expect(result).toMatchObject({
          successful: true,
          logIds: expectedLogIds,
        });
        if (expectedOperation === 'create') {
          expect(connector.createMessageLog).toHaveBeenCalledTimes(1);
          expect(connector.updateMessageLog).not.toHaveBeenCalled();
        } else if (expectedOperation === 'update') {
          expect(connector.createMessageLog).not.toHaveBeenCalled();
          expect(connector.updateMessageLog).toHaveBeenCalledTimes(1);
        } else {
          expect(connector.createMessageLog).not.toHaveBeenCalled();
          expect(connector.updateMessageLog).not.toHaveBeenCalled();
        }

        const persisted = await MessageLogModel.findByPk(expectedPersistedId);
        expect(persisted).not.toBeNull();
        expect(persisted.thirdPartyLogId).toBe(providerLogId);
        if (isShared) {
          expect(connector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
            sharedSMSLogContent: expect.objectContaining({
              subject: 'SMS conversation with Message Contact',
            }),
          }));
        }
      },
    );

    test.each<[any]>(messageLogAuthCases as [any][])(
      '$label',
      async ({ proxyId, refreshedAccessToken, incomingOverrides }) => {
        const user = buildMessageLogUser({
          platformAdditionalInfo: {
            proxyId,
            tokenUrl: 'https://auth.example.test/token',
          },
        });
        await UserModel.create(user);

        const proxyConfig = { id: proxyId, name: 'Message proxy config' };
        Connector.getProxyConfig.mockResolvedValue(proxyConfig);
        const connector = buildMessageConnector({
          getAuthType: jest.fn().mockResolvedValue('oauth'),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);
        oauth.getOAuthApp.mockReturnValue({ id: 'message-oauth-app' });
        oauth.checkAndRefreshAccessToken.mockResolvedValue({
          ...user,
          accessToken: refreshedAccessToken,
        });

        const result = await logHandler.createMessageLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData: buildMessageIncomingData(incomingOverrides),
        });

        expect(result.successful).toBe(true);
        expect(Connector.getProxyConfig).toHaveBeenCalledWith(proxyId);
        expect(connector.getAuthType).toHaveBeenCalledWith({ proxyId, proxyConfig });
        expect(connector.getOauthInfo).toHaveBeenCalledWith(expect.objectContaining({
          proxyId,
          proxyConfig,
          tokenUrl: 'https://auth.example.test/token',
        }));
        expect(connector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
          authHeader: `Bearer ${refreshedAccessToken}`,
          proxyConfig,
        }));
      },
    );

    test.each<[any]>(messageLogDatabaseFailureCases as [any][])(
      '$label returns a stable failure result',
      async ({ target }) => {
        const user = buildMessageLogUser({ id: `database-message-user-${target}` });
        if (target !== 'userLookup') {
          await UserModel.create(user);
        }

        const connector = buildMessageConnector();
        connectorRegistry.getConnector.mockReturnValue(connector);
        if (target === 'userLookup') {
          jest.spyOn(UserModel, 'findByPk').mockRejectedValueOnce(new Error('User lookup failed'));
        } else if (target === 'messageLookup') {
          jest.spyOn(MessageLogModel, 'findAll').mockRejectedValueOnce(new Error('Message lookup failed'));
        } else if (target === 'conversationLookup') {
          jest.spyOn(MessageLogModel, 'findOne').mockRejectedValueOnce(new Error('Conversation lookup failed'));
        } else {
          jest.spyOn(MessageLogModel, 'create').mockRejectedValueOnce(new Error('Message persistence failed'));
        }

        const result = await logHandler.createMessageLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData: buildMessageIncomingData({
            logInfo: {
              conversationId: `database-conversation-${target}`,
              conversationLogId: `database-conversation-log-${target}`,
              messages: [{ id: `database-message-${target}` }],
            },
          }),
        });

        expect(result.successful).toBe(false);
        expect(result.returnMessage).toEqual(expect.objectContaining({
          messageType: 'warning',
        }));
      },
    );

    test.each<[any]>(messageLogResultCases as [any][])(
      'Create handles $label',
      async ({ connectorResult, expectedSuccessful, expectedLogIds }) => {
        const user = buildMessageLogUser({ id: 'message-result-user' });
        await UserModel.create(user);
        const connector = buildMessageConnector({
          createMessageLog: jest.fn().mockResolvedValue(connectorResult),
        });
        connectorRegistry.getConnector.mockReturnValue(connector);

        const result = await logHandler.createMessageLog({
          platform: 'testCRM',
          userId: user.id,
          incomingData: buildMessageIncomingData({
            logInfo: {
              conversationId: 'message-result-conversation',
              conversationLogId: 'message-result-conversation-log',
              messages: [{ id: 'message-result-message' }],
            },
          }),
        });

        expect(result.successful).toBe(expectedSuccessful);
        expect(result.logIds).toEqual(expectedLogIds);
        await expect(MessageLogModel.findByPk('message-result-message')).resolves.toBeNull();
      },
    );

    test(oldestFirstMessageCase.label, async () => {
      const user = buildMessageLogUser({ id: 'ordered-message-user' });
      await UserModel.create(user);
      const connector = buildMessageConnector({
        createMessageLog: jest.fn().mockResolvedValue({
          logId: 'provider-ordered-message-log',
          returnMessage: { message: 'Message logged', messageType: 'success', ttl: 3000 },
          extraDataTracking: {},
        }),
      });
      connectorRegistry.getConnector.mockReturnValue(connector);

      const result = await logHandler.createMessageLog({
        platform: 'testCRM',
        userId: user.id,
        incomingData: buildMessageIncomingData(oldestFirstMessageCase.incomingOverrides),
      });

      expect(result.logIds).toEqual(oldestFirstMessageCase.expectedProviderOrder);
      expect(connector.createMessageLog).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.objectContaining({ id: oldestFirstMessageCase.expectedProviderOrder[0] }),
      }));
      expect(connector.updateMessageLog.mock.calls.map(([params]) => params.message.id)).toEqual(
        oldestFirstMessageCase.expectedProviderOrder.slice(1),
      );
    });
  });

  describe('saveNoteCache', () => {
    test('should successfully save note cache', async () => {
      // Arrange
      NoteCache.create.mockResolvedValue({ sessionId: 'session-123', note: 'Test note' });

      // Act
      const result = await logHandler.saveNoteCache({
        sessionId: 'session-123',
        note: 'Test note'
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(result.returnMessage).toBe('Note cache saved');
      expect(NoteCache.create).toHaveBeenCalled();
    });

    test('should handle errors when saving note cache', async () => {
      // Arrange
      NoteCache.create.mockRejectedValue(new Error('DynamoDB error'));

      // Act
      const result = await logHandler.saveNoteCache({
        sessionId: 'session-123',
        note: 'Test note'
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.message).toBe('Error performing saveNoteCache');
      expect(result.returnMessage.messageType).toBe('warning');
    });
  });

  describe('handleAsyncPluginCallback', () => {
    test('rejects unrelated cache records without changing their state', async () => {
      await CacheModel.create({ id: 'auth-task', cacheKey: 'auth-session', status: 'pending', data: { token: 'private' } });
      expect((await logHandler.handleAsyncPluginCallback({ taskId: 'auth-task', body: { successful: true } })).statusCode).toBe(404);
      expect((await CacheModel.findByPk('auth-task')).status).toBe('pending');
      expect(analytics.track).not.toHaveBeenCalled();
    });

    test('records one terminal event for concurrent SMS callbacks without invoking CRM note updates', async () => {
      await CacheModel.create({ id: 'sms-task', status: 'pending', cacheKey: 'asyncPluginTask-sms',
        expiry: new Date(Date.now() + 60000), data: { logType: 'sms', analytics: {
          startedAt: Date.now() - 100, identity: { extensionId: 'owner-hash' },
          properties: { executionId: 'sms-task', pluginId: 'sms', executionMode: 'async' },
        } } });
      await Promise.all([true, true].map(successful => logHandler.handleAsyncPluginCallback({ taskId: 'sms-task', body: { successful } })));
      expect(analytics.track.mock.calls.filter(([event]) => event.eventName === 'Plugin Execution Finished')).toHaveLength(1);
      expect(analytics.track).toHaveBeenCalledWith(expect.objectContaining({ eventName: 'Plugin Execution Finished',
        extras: expect.objectContaining({ outcome: 'success', executionId: 'sms-task' }) }));
      expect(connectorRegistry.getConnector).not.toHaveBeenCalled();
    });

    test('does not revive a failed task on a repeated successful callback', async () => {
      await CacheModel.create({ id: 'failed-task', status: 'failed', cacheKey: 'asyncPluginTask-call', data: {} });
      expect((await logHandler.handleAsyncPluginCallback({ taskId: 'failed-task', body: { successful: true } })).statusCode).toBe(200);
      expect(analytics.track).not.toHaveBeenCalled();
      expect((await CacheModel.findByPk('failed-task')).status).toBe('failed');
    });

    test('should return not found when callback task cache is missing', async () => {
      const result = await logHandler.handleAsyncPluginCallback({
        taskId: 'missing-task',
        body: {
          successful: true,
          note: 'Callback note'
        }
      });

      expect(result).toEqual({
        statusCode: 404,
        body: { successful: false, message: 'Async task not found' }
      });
    });

    test('should append callback note once and retain completed task until expiry', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });
      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        extensionNumber: '',
        platform: 'testCRM',
        thirdPartyLogId: 'log-1',
        userId: 'test-user-id',
        contactId: 'contact-1'
      });
      await CacheModel.create({
        id: 'task-1',
        status: 'pending',
        userId: 'test-user-id',
        cacheKey: 'asyncPluginTask-testPlugin',
        expiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        data: {
          pluginId: 'testPlugin',
          platform: 'testCRM',
          userId: 'test-user-id',
          sessionId: 'session-1',
          extensionNumber: '',
          incomingData: {
            logInfo: {
              sessionId: 'session-1',
              startTime: '2026-06-12T10:00:00.000Z',
              duration: 120,
              result: 'Completed',
              direction: 'Outbound',
              from: { phoneNumber: '+1234567890' },
              to: { phoneNumber: '+1987654321' }
            },
            note: 'Original note'
          },
          hashedAccountId: 'hashed-123',
          isFromSSCL: false
        }
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        getCallLog: jest.fn().mockResolvedValue({
          callLogInfo: {
            fullBody: '- Note: Existing note\n- Summary: Existing summary',
            note: 'Existing note',
            fullLogResponse: { id: 'log-1' }
          }
        }),
        updateCallLog: jest.fn().mockResolvedValue({
          updatedNote: 'Existing note\n\nCallback note'
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Updated composed log');

      const result = await logHandler.handleAsyncPluginCallback({
        taskId: 'task-1',
        body: {
          successful: true,
          message: 'Done',
          note: 'Callback note'
        }
      });

      expect(result).toEqual({
        statusCode: 200,
        body: { successful: true }
      });
      expect(composeCallLog).toHaveBeenCalledWith(expect.objectContaining({
        existingBody: '- Note: Existing note\n- Summary: Existing summary',
        note: 'Existing note\n\nCallback note'
      }));
      expect(mockConnector.updateCallLog).toHaveBeenCalledWith(expect.objectContaining({
        note: 'Existing note\n\nCallback note',
        composedLogDetails: 'Updated composed log',
        existingCallLogDetails: { id: 'log-1' }
      }));
      expect((await CacheModel.findByPk('task-1')).status).toBe('completed');
      await logHandler.handleAsyncPluginCallback({ taskId: 'task-1', body: { successful: true, note: 'Callback note' } });
      expect(mockConnector.updateCallLog).toHaveBeenCalledTimes(1);
    });

    test('should mark task cache failed when callback reports failure', async () => {
      await CacheModel.create({
        id: 'task-failed',
        status: 'pending',
        userId: 'test-user-id',
        cacheKey: 'asyncPluginTask-testPlugin',
        expiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        data: {
          pluginId: 'testPlugin',
          platform: 'testCRM',
          userId: 'test-user-id',
          sessionId: 'session-1'
        }
      });

      const result = await logHandler.handleAsyncPluginCallback({
        taskId: 'task-failed',
        body: {
          successful: false,
          message: 'Plugin failed',
          note: 'Ignored note'
        }
      });

      expect(result).toEqual({
        statusCode: 200,
        body: { successful: true }
      });
      const cache = await CacheModel.findByPk('task-failed');
      expect(cache.status).toBe('failed');
      expect(cache.data.message).toBe('Plugin failed');
    });

    test('should mark expired task timed out and return not found', async () => {
      await CacheModel.create({
        id: 'task-expired',
        status: 'pending',
        userId: 'test-user-id',
        cacheKey: 'asyncPluginTask-testPlugin',
        expiry: new Date(Date.now() - 1000),
        data: {
          pluginId: 'testPlugin',
          platform: 'testCRM',
          userId: 'test-user-id',
          sessionId: 'session-1'
        }
      });

      const result = await logHandler.handleAsyncPluginCallback({
        taskId: 'task-expired',
        body: {
          successful: true,
          note: 'Late callback note'
        }
      });

      expect(result).toEqual({
        statusCode: 404,
        body: { successful: false, message: 'Async task not found' }
      });
      expect((await CacheModel.findByPk('task-expired')).status).toBe('timed_out');
      expect(connectorRegistry.getConnector).not.toHaveBeenCalled();
    });

    test('should mark task failed when callback cannot find the original call log', async () => {
      await CacheModel.create({
        id: 'task-missing-log',
        status: 'pending',
        userId: 'test-user-id',
        cacheKey: 'asyncPluginTask-testPlugin',
        expiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        data: {
          pluginId: 'testPlugin',
          platform: 'testCRM',
          userId: 'test-user-id',
          sessionId: 'missing-session',
          extensionNumber: '',
          incomingData: {
            logInfo: {
              sessionId: 'missing-session'
            }
          }
        }
      });

      const result = await logHandler.handleAsyncPluginCallback({
        taskId: 'task-missing-log',
        body: {
          successful: true,
          note: 'Callback note'
        }
      });

      expect(result).toEqual({
        statusCode: 500,
        body: { successful: false, message: 'Call log not found for async plugin task' }
      });
      const cache = await CacheModel.findByPk('task-missing-log');
      expect(cache.status).toBe('failed');
      expect(cache.data.message).toBe('Call log not found for async plugin task');
      expect(connectorRegistry.getConnector).not.toHaveBeenCalled();
    });

    test('should mark task failed when callback note cannot be written to CRM', async () => {
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });
      await CallLogModel.create({
        id: 'call-1',
        sessionId: 'session-1',
        extensionNumber: '',
        platform: 'testCRM',
        thirdPartyLogId: 'log-1',
        userId: 'test-user-id',
        contactId: 'contact-1'
      });
      await CacheModel.create({
        id: 'task-update-failed',
        status: 'pending',
        userId: 'test-user-id',
        cacheKey: 'asyncPluginTask-testPlugin',
        expiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        data: {
          pluginId: 'testPlugin',
          platform: 'testCRM',
          userId: 'test-user-id',
          sessionId: 'session-1',
          extensionNumber: '',
          incomingData: {
            logInfo: {
              sessionId: 'session-1',
              startTime: '2026-06-12T10:00:00.000Z',
              duration: 120,
              result: 'Completed',
              direction: 'Outbound',
              from: { phoneNumber: '+1234567890' },
              to: { phoneNumber: '+1987654321' }
            },
            note: 'Original note'
          },
          hashedAccountId: 'hashed-123',
          isFromSSCL: false
        }
      });
      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        getCallLog: jest.fn().mockResolvedValue({
          callLogInfo: {
            fullBody: 'Existing body',
            note: 'Existing note',
            fullLogResponse: { id: 'log-1' }
          }
        }),
        updateCallLog: jest.fn().mockRejectedValue(new Error('CRM update failed'))
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Updated composed log');

      const result = await logHandler.handleAsyncPluginCallback({
        taskId: 'task-update-failed',
        body: {
          successful: true,
          note: 'Callback note'
        }
      });

      expect(result).toEqual({
        statusCode: 500,
        body: { successful: false, message: 'CRM update failed' }
      });
      const cache = await CacheModel.findByPk('task-update-failed');
      expect(cache).not.toBeNull();
      expect(cache.status).toBe('failed');
      expect(cache.data.message).toBe('CRM update failed');
      expect(mockConnector.updateCallLog).toHaveBeenCalled();
    });
    test('should reject callback without successful boolean', async () => {
      const result = await logHandler.handleAsyncPluginCallback({
        taskId: 'task-1',
        body: {
          message: 'Missing status'
        }
      });

      expect(result).toEqual({
        statusCode: 400,
        body: { successful: false, message: 'successful is required' }
      });
    });
  });

  describe('Error Handling', () => {
    test('should handle 429 rate limit error in createCallLog', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockRejectedValue({
          response: { status: 429 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log');

      const incomingData = {
        logInfo: {
          sessionId: 'session-rate-limit',
          telephonySessionId: 'tel-session',
          direction: 'Outbound',
          from: { phoneNumber: '+1234567890' },
          to: { phoneNumber: '+0987654321' }
        },
        contactId: 'contact-123',
        note: 'Test'
      };

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.returnMessage.messageType).toBe('warning');
    });

    test('should handle 401 authorization error in createCallLog', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'test-token',
        platformAdditionalInfo: {}
      });

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64-encoded'),
        getLogFormatType: jest.fn().mockReturnValue('text/plain'),
        createCallLog: jest.fn().mockRejectedValue({
          response: { status: 401 }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      composeCallLog.mockReturnValue('Composed log');

      const incomingData = {
        logInfo: {
          sessionId: 'session-auth-error',
          telephonySessionId: 'tel-session',
          direction: 'Outbound',
          from: { phoneNumber: '+1234567890' },
          to: { phoneNumber: '+0987654321' }
        },
        contactId: 'contact-123',
        note: 'Test'
      };

      // Act
      const result = await logHandler.createCallLog({
        platform: 'testCRM',
        userId: 'test-user-id',
        incomingData,
        hashedAccountId: 'hashed-123',
        isFromSSCL: false
      });

      // Assert
      expect(result.successful).toBe(false);
      expect(result.extraDataTracking.statusCode).toBe(401);
    });
  });
});

export {};
