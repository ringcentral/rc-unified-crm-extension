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

jest.mock('axios');
jest.mock('../../connector/registry');
jest.mock('../../lib/oauth');
jest.mock('../../lib/ringcentral');
jest.mock('../../models/dynamo/connectorSchema', () => ({
  Connector: {
    getProxyConfig: jest.fn()
  }
}));

const axios = require('axios');
const adminHandler = require('../../handlers/admin');
const { AdminConfigModel } = require('../../models/adminConfigModel');
const { UserModel } = require('../../models/userModel');
const connectorRegistry = require('../../connector/registry');
const oauth = require('../../lib/oauth');
const { RingCentral } = require('../../lib/ringcentral');
const { Connector } = require('../../models/dynamo/connectorSchema');
const { sequelize } = require('../../models/sequelize');
const { getHashValue } = require('../../lib/util');
const {
  userAutoMatchRuleCases,
  incrementalUserMappingPersistenceCases,
} = require('../data/userMappingCases');

describe('Admin Handler', () => {
  beforeAll(async () => {
    await AdminConfigModel.sync({ force: true });
    await UserModel.sync({ force: true });
  });

  afterEach(async () => {
    await AdminConfigModel.destroy({ where: {} });
    await UserModel.destroy({ where: {} });
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await sequelize.close();
  });

  describe('validateAdminRole', () => {
    test('should return validated true when user has admin permissions', async () => {
      // Arrange
      axios.get.mockResolvedValue({
        data: {
          permissions: {
            admin: { enabled: true }
          },
          account: { id: 'rc-account-123' },
          id: 'extension-123'
        }
      });

      // Act
      const result = await adminHandler.validateAdminRole({
        rcAccessToken: 'valid-token'
      });

      // Assert
      expect(result.isValidated).toBe(true);
      expect(result.rcAccountId).toBe('rc-account-123');
      expect(axios.get).toHaveBeenCalledWith(
        'https://platform.ringcentral.com/restapi/v1.0/account/~/extension/~',
        { headers: { Authorization: 'Bearer valid-token' } }
      );
    });

    test('should return validated false when user lacks admin permissions', async () => {
      // Arrange
      axios.get.mockResolvedValue({
        data: {
          permissions: {
            admin: { enabled: false }
          },
          account: { id: 'rc-account-456' },
          id: 'extension-456'
        }
      });

      // Act
      const result = await adminHandler.validateAdminRole({
        rcAccessToken: 'non-admin-token'
      });

      // Assert
      expect(result.isValidated).toBe(false);
      expect(result.rcAccountId).toBe('rc-account-456');
    });

    test('should return validated true for dev pass list extension', async () => {
      // Arrange
      const originalEnv = process.env.ADMIN_EXTENSION_ID_DEV_PASS_LIST;
      process.env.ADMIN_EXTENSION_ID_DEV_PASS_LIST = '999,1000,1001';

      axios.get.mockResolvedValue({
        data: {
          permissions: {
            admin: { enabled: false }
          },
          account: { id: 'rc-account-dev' },
          id: 1000
        }
      });

      // Act
      const result = await adminHandler.validateAdminRole({
        rcAccessToken: 'dev-token'
      });

      // Assert
      expect(result.isValidated).toBe(true);

      // Cleanup
      process.env.ADMIN_EXTENSION_ID_DEV_PASS_LIST = originalEnv;
    });
  });

  describe('validateRcUserToken', () => {
    test('should return rc account and extension identity from valid token', async () => {
      axios.get.mockResolvedValue({
        data: {
          account: { id: 'rc-account-789' },
          id: 'extension-789',
          contact: {
            firstName: 'Alex',
            lastName: 'Johnson'
          }
        }
      });

      const result = await adminHandler.validateRcUserToken({
        rcAccessToken: 'valid-user-token'
      });

      expect(result).toEqual({
        rcAccountId: 'rc-account-789',
        rcExtensionId: 'extension-789'
      });
      expect(axios.get).toHaveBeenCalledWith(
        'https://platform.ringcentral.com/restapi/v1.0/account/~/extension/~',
        { headers: { Authorization: 'Bearer valid-user-token' } }
      );
    });

    test('should throw when rcAccessToken is missing', async () => {
      await expect(adminHandler.validateRcUserToken({})).rejects.toThrow('rcAccessToken is required');
      expect(axios.get).not.toHaveBeenCalled();
    });
  });

  describe('upsertAdminSettings', () => {
    test('should create new admin config when none exists', async () => {
      // Act
      await adminHandler.upsertAdminSettings({
        hashedRcAccountId: 'hashed-123',
        adminSettings: {
          userSettings: { autoLogCalls: true, autoLogMessages: false }
        }
      });

      // Assert
      const config = await AdminConfigModel.findByPk('hashed-123');
      expect(config).not.toBeNull();
      expect(config.userSettings).toEqual({ autoLogCalls: true, autoLogMessages: false });
    });

    test('should update existing admin config', async () => {
      // Arrange
      await AdminConfigModel.create({
        id: 'hashed-existing',
        userSettings: { autoLogCalls: false, autoLogMessages: true }
      });

      // Act
      await adminHandler.upsertAdminSettings({
        hashedRcAccountId: 'hashed-existing',
        adminSettings: {
          userSettings: { autoLogCalls: true, autoLogMessages: false }
        }
      });

      // Assert
      const config = await AdminConfigModel.findByPk('hashed-existing');
      expect(config.userSettings).toEqual({ autoLogCalls: true, autoLogMessages: false });
    });

    test('keeps stored RingCX agent IDs when a legacy writer omits rcxAgentIds', async () => {
      await AdminConfigModel.create({
        id: 'hashed-legacy-write',
        userMappings: [
          { crmUserId: 'crm-1', rcExtensionId: ['ext-1', 'ext-2'], rcxAgentIds: { 'ext-1': ['9001'], 'ext-2': ['9002'] } },
          { crmUserId: 'crm-2', rcExtensionId: ['ext-3'], rcxAgentIds: { 'ext-3': ['9003'] } }
        ]
      });

      await adminHandler.upsertAdminSettings({
        hashedRcAccountId: 'hashed-legacy-write',
        adminSettings: {
          userMappings: [
            { crmUserId: 'crm-1', rcExtensionId: ['ext-1'] },
            { crmUserId: 'crm-2', rcExtensionId: [] }
          ]
        }
      });

      const config = await AdminConfigModel.findByPk('hashed-legacy-write');
      expect(config.userMappings).toEqual([
        { crmUserId: 'crm-1', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': ['9001'] } },
        { crmUserId: 'crm-2', rcExtensionId: [] }
      ]);
    });

    test('clears RingCX agent IDs that a writer explicitly empties', async () => {
      await AdminConfigModel.create({
        id: 'hashed-explicit-clear',
        userMappings: [
          { crmUserId: 'crm-1', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': ['9001'] } }
        ]
      });

      await adminHandler.upsertAdminSettings({
        hashedRcAccountId: 'hashed-explicit-clear',
        adminSettings: {
          userMappings: [{ crmUserId: 'crm-1', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': [] } }]
        }
      });

      const config = await AdminConfigModel.findByPk('hashed-explicit-clear');
      expect(config.userMappings).toEqual([{ crmUserId: 'crm-1', rcExtensionId: ['ext-1'] }]);
    });
  });

  describe('getAdminSettings', () => {
    test('should return admin settings when they exist', async () => {
      // Arrange
      await AdminConfigModel.create({
        id: 'hashed-get-test',
        userSettings: { autoLogCalls: true, autoLogMessages: true }
      });

      // Act
      const result = await adminHandler.getAdminSettings({
        hashedRcAccountId: 'hashed-get-test'
      });

      // Assert
      expect(result).not.toBeNull();
      expect(result.userSettings).toEqual({ autoLogCalls: true, autoLogMessages: true });
    });

    test('should return null when settings do not exist', async () => {
      // Act
      const result = await adminHandler.getAdminSettings({
        hashedRcAccountId: 'non-existent'
      });

      // Assert
      expect(result).toBeNull();
    });
  });

  describe('updateAdminRcTokens', () => {
    test('should update tokens for existing config', async () => {
      // Arrange
      await AdminConfigModel.create({
        id: 'hashed-token-test',
        adminAccessToken: 'old-access',
        adminRefreshToken: 'old-refresh',
        adminTokenExpiry: new Date('2024-01-01')
      });

      const newExpiry = new Date('2024-12-31');

      // Act
      await adminHandler.updateAdminRcTokens({
        hashedRcAccountId: 'hashed-token-test',
        adminAccessToken: 'new-access',
        adminRefreshToken: 'new-refresh',
        adminTokenExpiry: newExpiry
      });

      // Assert
      const config = await AdminConfigModel.findByPk('hashed-token-test');
      expect(config.adminAccessToken).toBe('new-access');
      expect(config.adminRefreshToken).toBe('new-refresh');
    });

    test('should create new config with tokens when none exists', async () => {
      // Arrange
      const expiry = new Date('2024-12-31');

      // Act
      await adminHandler.updateAdminRcTokens({
        hashedRcAccountId: 'hashed-new-token',
        adminAccessToken: 'new-access-token',
        adminRefreshToken: 'new-refresh-token',
        adminTokenExpiry: expiry
      });

      // Assert
      const config = await AdminConfigModel.findByPk('hashed-new-token');
      expect(config).not.toBeNull();
      expect(config.adminAccessToken).toBe('new-access-token');
      expect(config.adminRefreshToken).toBe('new-refresh-token');
    });
  });

  describe('getServerLoggingSettings', () => {
    test('should return settings from platform module when available', async () => {
      // Arrange
      const mockUser = { platform: 'testCRM', accessToken: 'token' };
      const mockSettings = { enableAutoLog: true, logLevel: 'debug' };

      const mockConnector = {
        getServerLoggingSettings: jest.fn().mockResolvedValue(mockSettings)
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await adminHandler.getServerLoggingSettings({ user: mockUser });

      // Assert
      expect(result).toEqual(mockSettings);
      expect(mockConnector.getServerLoggingSettings).toHaveBeenCalledWith({ user: mockUser });
    });

    test('should return empty object when platform module lacks getServerLoggingSettings', async () => {
      // Arrange
      const mockUser = { platform: 'testCRM', accessToken: 'token' };

      const mockConnector = {};
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await adminHandler.getServerLoggingSettings({ user: mockUser });

      // Assert
      expect(result).toEqual({});
    });
  });

  describe('updateServerLoggingSettings', () => {
    test('should update settings via platform module when available', async () => {
      // Arrange
      const mockUser = { platform: 'testCRM', accessToken: 'token' };
      const additionalFieldValues = { field1: 'value1' };

      const mockConnector = {
        getOauthInfo: jest.fn().mockResolvedValue({
          clientId: 'id',
          clientSecret: 'secret',
          accessTokenUri: 'https://token.url'
        }),
        updateServerLoggingSettings: jest.fn().mockResolvedValue({
          successful: true,
          returnMessage: { message: 'Settings updated' }
        })
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      oauth.getOAuthApp.mockReturnValue({});

      // Act
      const result = await adminHandler.updateServerLoggingSettings({
        user: mockUser,
        additionalFieldValues
      });

      // Assert
      expect(result.successful).toBe(true);
      expect(mockConnector.updateServerLoggingSettings).toHaveBeenCalled();
    });

    test('should return empty object when platform module lacks updateServerLoggingSettings', async () => {
      // Arrange
      const mockUser = { platform: 'testCRM', accessToken: 'token' };

      const mockConnector = {
        getOauthInfo: jest.fn().mockResolvedValue({})
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      oauth.getOAuthApp.mockReturnValue({});

      // Act
      const result = await adminHandler.updateServerLoggingSettings({
        user: mockUser,
        additionalFieldValues: {}
      });

      // Assert
      expect(result).toEqual({});
    });
  });

  describe('getAdminReport', () => {
    test('should return empty stats when RC credentials are not configured', async () => {
      // Arrange
      const originalServer = process.env.RINGCENTRAL_SERVER;
      delete process.env.RINGCENTRAL_SERVER;

      // Act
      const result = await adminHandler.getAdminReport({
        rcAccountId: 'account-123',
        timezone: 'America/Los_Angeles',
        timeFrom: '2024-01-01',
        timeTo: '2024-01-31',
        groupBy: 'Users'
      });

      // Assert
      expect(result).toEqual({ callLogStats: {} });

      // Cleanup
      if (originalServer) {
        process.env.RINGCENTRAL_SERVER = originalServer;
      }
    });

    test('should handle errors and return empty stats', async () => {
      // Arrange
      const originalServer = process.env.RINGCENTRAL_SERVER;
      const originalClientId = process.env.RINGCENTRAL_CLIENT_ID;
      const originalClientSecret = process.env.RINGCENTRAL_CLIENT_SECRET;

      process.env.RINGCENTRAL_SERVER = 'https://platform.ringcentral.com';
      process.env.RINGCENTRAL_CLIENT_ID = 'test-client-id';
      process.env.RINGCENTRAL_CLIENT_SECRET = 'test-client-secret';

      // Mock AdminConfigModel.findByPk to throw error
      jest.spyOn(AdminConfigModel, 'findByPk').mockRejectedValueOnce(new Error('Database error'));

      // Act
      const result = await adminHandler.getAdminReport({
        rcAccountId: 'account-123',
        timezone: 'America/Los_Angeles',
        timeFrom: '2024-01-01',
        timeTo: '2024-01-31',
        groupBy: 'Users'
      });

      // Assert
      expect(result).toEqual({ callLogStats: {} });

      // Cleanup
      process.env.RINGCENTRAL_SERVER = originalServer;
      process.env.RINGCENTRAL_CLIENT_ID = originalClientId;
      process.env.RINGCENTRAL_CLIENT_SECRET = originalClientSecret;
    });
  });

  describe('getUserReport', () => {
    test('should return empty stats when RC credentials are not configured', async () => {
      // Arrange
      const originalServer = process.env.RINGCENTRAL_SERVER;
      delete process.env.RINGCENTRAL_SERVER;

      // Act
      const result = await adminHandler.getUserReport({
        rcAccountId: 'account-123',
        rcExtensionId: 'extension-123',
        timezone: 'America/Los_Angeles',
        timeFrom: '2024-01-01',
        timeTo: '2024-01-31'
      });

      // Assert
      expect(result).toEqual({ callLogStats: {} });

      // Cleanup
      if (originalServer) {
        process.env.RINGCENTRAL_SERVER = originalServer;
      }
    });

    test('should handle errors and return null', async () => {
      // Arrange
      const originalServer = process.env.RINGCENTRAL_SERVER;
      const originalClientId = process.env.RINGCENTRAL_CLIENT_ID;
      const originalClientSecret = process.env.RINGCENTRAL_CLIENT_SECRET;

      process.env.RINGCENTRAL_SERVER = 'https://platform.ringcentral.com';
      process.env.RINGCENTRAL_CLIENT_ID = 'test-client-id';
      process.env.RINGCENTRAL_CLIENT_SECRET = 'test-client-secret';

      // Mock AdminConfigModel.findByPk to throw error
      jest.spyOn(AdminConfigModel, 'findByPk').mockRejectedValueOnce(new Error('Database error'));

      // Act
      const result = await adminHandler.getUserReport({
        rcAccountId: 'account-123',
        rcExtensionId: 'extension-123',
        timezone: 'America/Los_Angeles',
        timeFrom: '2024-01-01',
        timeTo: '2024-01-31'
      });

      // Assert
      expect(result).toBeNull();

      // Cleanup
      process.env.RINGCENTRAL_SERVER = originalServer;
      process.env.RINGCENTRAL_CLIENT_ID = originalClientId;
      process.env.RINGCENTRAL_CLIENT_SECRET = originalClientSecret;
    });
  });

  describe('getUserMapping', () => {
    test('should return empty array when platform module lacks getUserList', async () => {
      // Arrange
      await UserModel.create({
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'token',
        platformAdditionalInfo: {}
      });

      const mockConnector = {};
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await adminHandler.getUserMapping({
        user: { id: 'test-user-id', platform: 'testCRM', platformAdditionalInfo: {} },
        hashedRcAccountId: 'hashed-123',
        rcExtensionList: []
      });

      // Assert
      expect(result).toEqual([]);
    });

    test('should return empty array when proxy config lacks getUserList operation', async () => {
      // Arrange
      const user = {
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'token',
        platformAdditionalInfo: { proxyId: 'proxy-123' }
      };

      Connector.getProxyConfig.mockResolvedValue({
        operations: {}
      });

      const mockConnector = {
        getUserList: jest.fn()
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await adminHandler.getUserMapping({
        user,
        hashedRcAccountId: 'hashed-123',
        rcExtensionList: []
      });

      // Assert
      expect(result).toEqual([]);
    });

    test.each<[any]>(userAutoMatchRuleCases as [any][])(
      'should apply the isolated $label rule',
      async ({ crmUser, rcExtensions, expectedExtensionIds }) => {
        const hashedRcAccountId = `hashed-get-${crmUser.id}`;
        await AdminConfigModel.create({
          id: hashedRcAccountId,
          userMappings: [],
        });
        const user = {
          id: 'mapping-rule-user',
          platform: 'testCRM',
          accessToken: 'mapping-api-key',
          platformAdditionalInfo: {},
        };
        connectorRegistry.getConnector.mockReturnValue({
          getAuthType: jest.fn().mockResolvedValue('apiKey'),
          getBasicAuth: jest.fn().mockReturnValue('encoded-mapping-key'),
          getUserList: jest.fn().mockResolvedValue([crmUser]),
        });

        const result = await adminHandler.getUserMapping({
          user,
          hashedRcAccountId,
          rcExtensionList: rcExtensions,
        });

        expect(result).toHaveLength(1);
        expect(result[0].rcUser.map(rcUser => rcUser.extensionId)).toEqual(expectedExtensionIds);
        const persistedConfig = await AdminConfigModel.findByPk(hashedRcAccountId);
        expect(persistedConfig.userMappings).toEqual(
          expectedExtensionIds.length > 0
            ? [{ crmUserId: String(crmUser.id), rcExtensionId: expectedExtensionIds }]
            : [],
        );
      },
    );

    test.each<[any]>(incrementalUserMappingPersistenceCases as [any][])(
      'should persist $label',
      async ({
        label,
        initialMappings,
        crmUsers,
        rcExtensions,
        expectedResultExtensionIdsByCrmUser,
        expectedPersistedMappings,
      }) => {
        const hashedRcAccountId = `hashed-persistence-${label}`;
        await AdminConfigModel.create({
          id: hashedRcAccountId,
          userMappings: initialMappings,
        });
        const user = {
          id: 'mapping-persistence-user',
          platform: 'testCRM',
          accessToken: 'mapping-api-key',
          platformAdditionalInfo: {},
        };
        connectorRegistry.getConnector.mockReturnValue({
          getAuthType: jest.fn().mockResolvedValue('apiKey'),
          getBasicAuth: jest.fn().mockReturnValue('encoded-mapping-key'),
          getUserList: jest.fn().mockResolvedValue(crmUsers),
        });

        const result = await adminHandler.getUserMapping({
          user,
          hashedRcAccountId,
          rcExtensionList: rcExtensions,
        });

        for (const mappingResult of result) {
          expect(mappingResult.rcUser.map(rcUser => rcUser.extensionId)).toEqual(
            expectedResultExtensionIdsByCrmUser[mappingResult.crmUser.id],
          );
        }
        const persistedConfig = await AdminConfigModel.findByPk(hashedRcAccountId);
        expect(persistedConfig.userMappings).toEqual(expectedPersistedMappings);
      },
    );

    test('should map CRM users to RC extensions', async () => {
      // Arrange
      await AdminConfigModel.create({
        id: 'hashed-mapping',
        userMappings: []
      });

      const user = {
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'token',
        platformAdditionalInfo: {}
      };

      const crmUsers = [
        { id: 'crm-user-1', name: 'John Doe', email: 'john@example.com' },
        { id: 'crm-user-2', name: 'Jane Smith', email: 'jane@example.com' }
      ];

      const rcExtensions = [
        { id: 'ext-1', firstName: 'John', lastName: 'Doe', email: 'john@example.com', extensionNumber: '101' },
        { id: 'ext-2', firstName: 'Bob', lastName: 'Wilson', email: 'bob@example.com', extensionNumber: '102' }
      ];

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64'),
        getUserList: jest.fn().mockResolvedValue(crmUsers)
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await adminHandler.getUserMapping({
        user,
        hashedRcAccountId: 'hashed-mapping',
        rcExtensionList: rcExtensions
      });

      // Assert
      expect(result).toHaveLength(2);
      // John should be matched by email
      const johnMapping = result.find(m => m.crmUser.id === 'crm-user-1');
      expect(johnMapping.rcUser).toHaveLength(1);
      expect(johnMapping.rcUser[0].extensionId).toBe('ext-1');

      // Jane should not be matched
      const janeMapping = result.find(m => m.crmUser.id === 'crm-user-2');
      expect(janeMapping.rcUser).toHaveLength(0);
    });

    test('should preserve existing mappings', async () => {
      // Arrange
      await AdminConfigModel.create({
        id: 'hashed-existing-mapping',
        userMappings: [
          { crmUserId: 'crm-user-1', rcExtensionId: ['ext-existing'] }
        ]
      });

      const user = {
        id: 'test-user-id',
        platform: 'testCRM',
        accessToken: 'token',
        platformAdditionalInfo: {}
      };

      const crmUsers = [
        { id: 'crm-user-1', name: 'John Doe', email: 'john@example.com' }
      ];

      const rcExtensions = [
        { id: 'ext-existing', firstName: 'John', lastName: 'Doe', email: 'john@example.com', extensionNumber: '101' }
      ];

      const mockConnector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn().mockReturnValue('base64'),
        getUserList: jest.fn().mockResolvedValue(crmUsers)
      };
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Act
      const result = await adminHandler.getUserMapping({
        user,
        hashedRcAccountId: 'hashed-existing-mapping',
        rcExtensionList: rcExtensions
      });

      // Assert
      expect(result).toHaveLength(1);
      expect(result[0].rcUser[0].extensionId).toBe('ext-existing');
    });

    describe('RingCX agent IDs', () => {
      const user = {
        id: 'agent-mapping-user',
        platform: 'testCRM',
        accessToken: 'token',
        platformAdditionalInfo: {}
      };

      function mockCrmUsers(crmUsers) {
        connectorRegistry.getConnector.mockReturnValue({
          getAuthType: jest.fn().mockResolvedValue('apiKey'),
          getBasicAuth: jest.fn().mockReturnValue('base64'),
          getUserList: jest.fn().mockResolvedValue(crmUsers)
        });
      }

      test('returns discovered agent IDs on rcUser and stores them on new mappings', async () => {
        await AdminConfigModel.create({ id: 'hashed-agent-new', userMappings: [] });
        mockCrmUsers([
          { id: 'crm-1', name: 'John Doe', email: 'john@example.com' },
          { id: 'crm-2', name: 'Bob Wilson', email: 'bob@example.com' }
        ]);

        const result = await adminHandler.getUserMapping({
          user,
          hashedRcAccountId: 'hashed-agent-new',
          rcExtensionList: [
            { id: 'ext-1', name: 'John Doe', email: 'john@example.com', agentIds: [9001, '9002', '9001'] },
            { id: 'ext-2', name: 'Bob Wilson', email: 'bob@example.com', agentIds: [] }
          ]
        });

        expect(result.find(m => m.crmUser.id === 'crm-1').rcUser[0].agentIds).toEqual(['9001', '9002']);
        expect(result.find(m => m.crmUser.id === 'crm-2').rcUser[0].agentIds).toEqual([]);
        const persistedConfig = await AdminConfigModel.findByPk('hashed-agent-new');
        expect(persistedConfig.userMappings).toEqual([
          { crmUserId: 'crm-1', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': ['9001', '9002'] } },
          { crmUserId: 'crm-2', rcExtensionId: ['ext-2'] }
        ]);
      });

      test('keeps stored agent IDs for existing mappings when the extension list has no agentIds', async () => {
        await AdminConfigModel.create({
          id: 'hashed-agent-stored',
          userMappings: [
            { crmUserId: 'crm-1', rcExtensionId: ['ext-1', 'ext-2'], rcxAgentIds: { 'ext-1': ['9001'] } }
          ]
        });
        mockCrmUsers([{ id: 'crm-1', name: 'John Doe', email: 'john@example.com' }]);

        const result = await adminHandler.getUserMapping({
          user,
          hashedRcAccountId: 'hashed-agent-stored',
          rcExtensionList: [
            { id: 'ext-1', name: 'John Doe', email: 'john@example.com' },
            { id: 'ext-2', name: 'John Desk', email: 'desk@example.com' }
          ]
        });

        expect(result[0].rcUser.map(rcUser => rcUser.agentIds)).toEqual([['9001'], []]);
      });

      test('prefers discovered agent IDs over stored agent IDs for existing mappings', async () => {
        await AdminConfigModel.create({
          id: 'hashed-agent-discovered',
          userMappings: [
            { crmUserId: 'crm-1', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': ['9001'] } }
          ]
        });
        mockCrmUsers([{ id: 'crm-1', name: 'John Doe', email: 'john@example.com' }]);

        const result = await adminHandler.getUserMapping({
          user,
          hashedRcAccountId: 'hashed-agent-discovered',
          rcExtensionList: [{ id: 'ext-1', name: 'John Doe', email: 'john@example.com', agentIds: ['9005'] }]
        });

        expect(result[0].rcUser[0].agentIds).toEqual(['9005']);
      });

      test('reinitializeUserMapping stores discovered agent IDs', async () => {
        mockCrmUsers([{ id: 'crm-1', name: 'John Doe', email: 'john@example.com' }]);

        const result = await adminHandler.reinitializeUserMapping({
          user,
          hashedRcAccountId: 'hashed-agent-reinit',
          rcExtensionList: [{ id: 'ext-1', name: 'John Doe', email: 'john@example.com', agentIds: ['9001'] }]
        });

        expect(result[0].rcUser[0].agentIds).toEqual(['9001']);
        const persistedConfig = await AdminConfigModel.findByPk('hashed-agent-reinit');
        expect(persistedConfig.userMappings).toEqual([
          { crmUserId: 'crm-1', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': ['9001'] } }
        ]);
      });

      test('reinitializeUserMapping keeps stored agent IDs when the extension list has no agentIds', async () => {
        await AdminConfigModel.create({
          id: 'hashed-agent-reinit-keep',
          userMappings: [
            { crmUserId: 'crm-old', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': ['9001'] } }
          ]
        });
        mockCrmUsers([{ id: 'crm-1', name: 'John Doe', email: 'john@example.com' }]);

        const result = await adminHandler.reinitializeUserMapping({
          user,
          hashedRcAccountId: 'hashed-agent-reinit-keep',
          rcExtensionList: [{ id: 'ext-1', name: 'John Doe', email: 'john@example.com' }]
        });

        expect(result[0].rcUser[0].agentIds).toEqual(['9001']);
        const persistedConfig = await AdminConfigModel.findByPk('hashed-agent-reinit-keep');
        expect(persistedConfig.userMappings).toEqual([
          { crmUserId: 'crm-1', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': ['9001'] } }
        ]);
      });

      test('reinitializeUserMapping clears stored agent IDs when discovery found none', async () => {
        await AdminConfigModel.create({
          id: 'hashed-agent-reinit-clear',
          userMappings: [
            { crmUserId: 'crm-1', rcExtensionId: ['ext-1'], rcxAgentIds: { 'ext-1': ['9001'] } }
          ]
        });
        mockCrmUsers([{ id: 'crm-1', name: 'John Doe', email: 'john@example.com' }]);

        await adminHandler.reinitializeUserMapping({
          user,
          hashedRcAccountId: 'hashed-agent-reinit-clear',
          rcExtensionList: [{ id: 'ext-1', name: 'John Doe', email: 'john@example.com', agentIds: [] }]
        });

        const persistedConfig = await AdminConfigModel.findByPk('hashed-agent-reinit-clear');
        expect(persistedConfig.userMappings).toEqual([
          { crmUserId: 'crm-1', rcExtensionId: ['ext-1'] }
        ]);
      });
    });
  });

  describe('reports and mapping branch coverage', () => {
    beforeEach(() => {
      process.env.RINGCENTRAL_SERVER = 'https://platform.example.com';
      process.env.RINGCENTRAL_CLIENT_ID = 'client-id';
      process.env.RINGCENTRAL_CLIENT_SECRET = 'client-secret';
      process.env.APP_SERVER = 'https://app.example.com';
      process.env.HASH_KEY = 'hash-key';
    });

    afterEach(() => {
      delete process.env.RINGCENTRAL_SERVER;
      delete process.env.RINGCENTRAL_CLIENT_ID;
      delete process.env.RINGCENTRAL_CLIENT_SECRET;
      delete process.env.APP_SERVER;
      delete process.env.HASH_KEY;
    });

    test('getAdminReport builds aggregation rows and skips unnamed records', async () => {
      const hashedAccountId = getHashValue('account', process.env.HASH_KEY);
      await AdminConfigModel.create({
        id: hashedAccountId,
        adminAccessToken: 'admin-token',
        adminRefreshToken: 'refresh-token',
        adminTokenExpiry: new Date(Date.now() + 60 * 60 * 1000)
      });
      const getCallsAggregationData = jest.fn().mockResolvedValue({
        data: {
          groupedBy: 'Users',
          records: [
            {},
            {
              info: { name: 'Agent 1' },
              counters: {
                callsByDirection: { values: { inbound: 2, outbound: 1 } },
                callsByResponse: { values: { answered: 1 } }
              },
              timers: {
                allCalls: { values: 90 }
              }
            },
            {
              info: { name: 'Agent 2' },
              counters: {
                callsByDirection: { values: { inbound: 0, outbound: 0 } },
                callsByResponse: { values: { answered: 0 } }
              },
              timers: {
                allCalls: { values: 0 }
              }
            }
          ]
        }
      });
      RingCentral.mockImplementation(() => ({
        getCallsAggregationData
      }));

      const result = await adminHandler.getAdminReport({
        rcAccountId: 'account',
        timezone: 'UTC',
        timeFrom: '2026-07-01T00:00:00Z',
        timeTo: '2026-07-31T23:59:59Z',
        groupBy: 'undefined'
      });

      expect(result.groupedBy).toBe('Users');
      expect(result.itemKeys).toEqual(['Agent 1', 'Agent 2']);
      expect(result.callLogStats[0]).toMatchObject({
        name: 'Agent 1',
        inboundCallCount: 2,
        outboundCallCount: 1,
        answeredCallCount: 1,
        answeredCallPercentage: '50.00%',
        totalTalkTime: '90.00',
        averageTalkTime: '30.00'
      });
      expect(result.callLogStats[1]).toMatchObject({
        name: 'Agent 2',
        answeredCallPercentage: '0%',
        totalTalkTime: 0,
        averageTalkTime: 0
      });
      expect(getCallsAggregationData).toHaveBeenCalledWith(expect.objectContaining({
        groupBy: 'Company'
      }));
    });

    test('getUserReport builds call and SMS stats', async () => {
      const hashedAccountId = getHashValue('account', process.env.HASH_KEY);
      await AdminConfigModel.create({
        id: hashedAccountId,
        adminAccessToken: 'admin-token',
        adminRefreshToken: 'refresh-token',
        adminTokenExpiry: new Date(Date.now() + 60 * 60 * 1000)
      });
      RingCentral.mockImplementation(() => ({
        getCallLogData: jest.fn().mockResolvedValue({
          records: [
            { direction: 'Inbound', result: 'Call connected', duration: 120 },
            { direction: 'Inbound', result: 'Missed', duration: 0 },
            { direction: 'Outbound', result: 'Accepted', duration: 60 }
          ]
        }),
        getSMSData: jest.fn().mockResolvedValue({
          records: [
            { direction: 'Outbound' },
            { direction: 'Inbound' },
            { direction: 'Inbound' }
          ]
        })
      }));

      const result = await adminHandler.getUserReport({
        rcAccountId: 'account',
        rcExtensionId: '101',
        timezone: 'UTC',
        timeFrom: '2026-07-01T00:00:00Z',
        timeTo: '2026-07-31T23:59:59Z'
      });

      expect(result).toEqual({
        callLogStats: {
          inboundCallCount: 2,
          outboundCallCount: 1,
          answeredCallCount: 1,
          answeredCallPercentage: '50.00%',
          totalTalkTime: 3,
          averageTalkTime: 1
        },
        smsLogStats: {
          smsSentCount: 1,
          smsReceivedCount: 2
        }
      });
    });

    test.each([
      { helper: 'getAdminReport', requests: ['getCallsAggregationData'] },
      { helper: 'getUserReport', requests: ['getCallLogData', 'getSMSData'] }
    ])('$helper saves rotated admin credentials and uses the new access token', async ({ helper, requests }) => {
      const hashedAccountId = getHashValue('account', process.env.HASH_KEY);
      await AdminConfigModel.create({
        id: hashedAccountId,
        adminAccessToken: 'expired-admin-token',
        adminRefreshToken: 'previous-refresh-token',
        adminTokenExpiry: new Date('2000-01-01T00:00:00Z')
      });
      const nextExpiry = new Date(Date.now() + 60 * 60 * 1000);
      const refreshToken = jest.fn().mockResolvedValue({
        access_token: 'new-admin-token',
        refresh_token: 'rotated-refresh-token',
        expire_time: nextExpiry
      });
      const client = {
        refreshToken,
        getCallsAggregationData: jest.fn().mockResolvedValue({ data: { records: [] } }),
        getCallLogData: jest.fn().mockResolvedValue({ records: [] }),
        getSMSData: jest.fn().mockResolvedValue({ records: [] })
      };
      RingCentral.mockImplementation(() => client);

      await adminHandler[helper]({ rcAccountId: 'account', rcExtensionId: '101' });

      expect(refreshToken).toHaveBeenCalledWith(expect.objectContaining({ refresh_token: 'previous-refresh-token' }));
      for (const request of requests) {
        expect(client[request]).toHaveBeenCalledWith(expect.objectContaining({
          token: { access_token: 'new-admin-token', token_type: 'Bearer' }
        }));
      }
      const persisted = await AdminConfigModel.findByPk(hashedAccountId);
      expect(persisted).toMatchObject({
        adminAccessToken: 'new-admin-token',
        adminRefreshToken: 'rotated-refresh-token',
        adminTokenExpiry: nextExpiry
      });
    });

    test('report helpers return empty data on missing env or provider errors', async () => {
      delete process.env.RINGCENTRAL_SERVER;
      await expect(adminHandler.getAdminReport({ rcAccountId: 'account' })).resolves.toEqual({
        callLogStats: {}
      });
      await expect(adminHandler.getUserReport({ rcAccountId: 'account' })).resolves.toEqual({
        callLogStats: {}
      });

      process.env.RINGCENTRAL_SERVER = 'https://platform.example.com';
      const hashedAccountId = getHashValue('account', process.env.HASH_KEY);
      await AdminConfigModel.create({
        id: hashedAccountId,
        adminAccessToken: 'admin-token',
        adminRefreshToken: 'refresh-token',
        adminTokenExpiry: new Date(Date.now() + 60 * 60 * 1000)
      });
      RingCentral.mockImplementation(() => ({
        getCallsAggregationData: jest.fn().mockRejectedValue(new Error('aggregation failed')),
        getCallLogData: jest.fn().mockRejectedValue(new Error('call log failed'))
      }));

      await expect(adminHandler.getAdminReport({ rcAccountId: 'account' })).resolves.toEqual({
        callLogStats: {}
      });
      await expect(adminHandler.getUserReport({ rcAccountId: 'account', rcExtensionId: '101' })).resolves.toBeNull();
    });

    test('getUserMapping updates existing mappings, creates new matches, and handles oauth revocation', async () => {
      await AdminConfigModel.create({
        id: 'hashed-branch-mapping',
        userMappings: [
          { crmUserId: 'crm-user-1', rcExtensionId: 'ext-existing' }
        ]
      });
      const user = {
        platform: 'testCRM',
        accessToken: 'api-key',
        platformAdditionalInfo: {}
      };
      const connector = {
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn(() => 'encoded-key'),
        getUserList: jest.fn().mockResolvedValue([
          { id: 'crm-user-1', name: 'Existing User', email: 'existing@example.com' },
          { id: 'crm-user-2', name: 'Jane Smith', email: 'jane@example.com' },
          { id: 'crm-user-3', name: 'No Match', email: 'nomatch@example.com' }
        ])
      };
      connectorRegistry.getConnector.mockReturnValue(connector);

      const result = await adminHandler.getUserMapping({
        user,
        hashedRcAccountId: 'hashed-branch-mapping',
        rcExtensionList: [
          { id: 'ext-existing', name: 'Existing RC', email: 'existing@example.com', extensionNumber: '100' },
          { id: 'ext-jane', firstName: 'Jane', lastName: 'Smith', email: 'jane@example.com', extensionNumber: '101' }
        ]
      });

      expect(result).toHaveLength(3);
      expect(result[0].rcUser[0].extensionId).toBe('ext-existing');
      expect(result[1].rcUser[0].extensionId).toBe('ext-jane');
      expect(result[2].rcUser).toEqual([]);
      const updatedConfig = await AdminConfigModel.findByPk('hashed-branch-mapping');
      expect(updatedConfig.userMappings).toEqual(expect.arrayContaining([
        expect.objectContaining({ crmUserId: 'crm-user-2', rcExtensionId: ['ext-jane'] })
      ]));

      connectorRegistry.getConnector.mockReturnValue({
        getUserList: jest.fn(),
        getAuthType: jest.fn().mockResolvedValue('oauth'),
        getOauthInfo: jest.fn().mockResolvedValue({})
      });
      oauth.checkAndRefreshAccessToken.mockResolvedValueOnce(null);
      await expect(adminHandler.getUserMapping({
        user: {
          platform: 'testCRM',
          hostname: 'crm.example.com',
          accessToken: 'expired-token',
          platformAdditionalInfo: {}
        },
        hashedRcAccountId: 'hashed-branch-mapping',
        rcExtensionList: []
      })).resolves.toMatchObject({
        successful: false,
        isRevokeUserSession: true
      });
    });

    test('getUserMapping initializes mappings when no admin config exists and reports database errors', async () => {
      const user = {
        platform: 'testCRM',
        accessToken: 'api-key',
        platformAdditionalInfo: {}
      };
      connectorRegistry.getConnector.mockReturnValue({
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn(() => 'encoded-key'),
        getUserList: jest.fn().mockResolvedValue([
          { id: 'crm-user-10', name: 'Alex Agent', email: 'alex@example.com' }
        ])
      });

      const result = await adminHandler.getUserMapping({
        user,
        hashedRcAccountId: 'hashed-new-mapping',
        rcExtensionList: [
          { id: 'ext-alex', firstName: 'Alex', lastName: 'Agent', email: 'alex@example.com', extensionNumber: '201' }
        ]
      });

      expect(result[0].rcUser[0].extensionId).toBe('ext-alex');
      const newConfig = await AdminConfigModel.findByPk('hashed-new-mapping');
      expect(newConfig.userMappings).toEqual([
        { crmUserId: 'crm-user-10', rcExtensionId: ['ext-alex'] }
      ]);

      jest.spyOn(AdminConfigModel, 'findByPk').mockRejectedValueOnce(new Error('read failed'));
      const errorResult = await adminHandler.getUserMapping({
        user,
        hashedRcAccountId: 'hashed-error',
        rcExtensionList: []
      });
      expect(errorResult.successful).toBe(false);
      AdminConfigModel.findByPk.mockRestore();
    });

    test('reinitializeUserMapping returns empty mappings when connector has no getUserList capability', async () => {
      const baseUser = {
        platform: 'testCRM',
        accessToken: 'api-key',
        platformAdditionalInfo: {}
      };

      connectorRegistry.getConnector.mockReturnValueOnce({});
      await expect(adminHandler.reinitializeUserMapping({
        user: baseUser,
        hashedRcAccountId: 'hashed-reinit',
        rcExtensionList: []
      })).resolves.toEqual([]);
    });

    test.each<[any]>(userAutoMatchRuleCases as [any][])(
      'reinitializeUserMapping should apply the isolated $label rule',
      async ({ crmUser, rcExtensions, expectedExtensionIds }) => {
        const hashedRcAccountId = `hashed-reinitialize-${crmUser.id}`;
        const user = {
          id: 'reinitialize-rule-user',
          platform: 'testCRM',
          accessToken: 'mapping-api-key',
          platformAdditionalInfo: {},
        };
        connectorRegistry.getConnector.mockReturnValue({
          getAuthType: jest.fn().mockResolvedValue('apiKey'),
          getBasicAuth: jest.fn().mockReturnValue('encoded-mapping-key'),
          getUserList: jest.fn().mockResolvedValue([crmUser]),
        });

        const result = await adminHandler.reinitializeUserMapping({
          user,
          hashedRcAccountId,
          rcExtensionList: rcExtensions,
        });

        expect(result).toHaveLength(1);
        expect(result[0].rcUser.map(rcUser => rcUser.extensionId)).toEqual(expectedExtensionIds);
        const persistedConfig = await AdminConfigModel.findByPk(hashedRcAccountId);
        expect(persistedConfig.userMappings).toEqual(
          expectedExtensionIds.length > 0
            ? [{ crmUserId: String(crmUser.id), rcExtensionId: expectedExtensionIds }]
            : [],
        );
      },
    );

    test('reinitializeUserMapping returns empty mappings when proxy config does not expose getUserList', async () => {
      const baseUser = {
        platform: 'testCRM',
        accessToken: 'api-key',
        platformAdditionalInfo: {}
      };

      connectorRegistry.getConnector.mockReturnValueOnce({ getUserList: jest.fn() });
      Connector.getProxyConfig.mockResolvedValueOnce({ operations: {} });
      await expect(adminHandler.reinitializeUserMapping({
        user: {
          ...baseUser,
          platformAdditionalInfo: { proxyId: 'proxy-1' }
        },
        hashedRcAccountId: 'hashed-reinit',
        rcExtensionList: []
      })).resolves.toEqual([]);
    });

    test('reinitializeUserMapping revokes the session when OAuth refresh fails', async () => {
      const baseUser = {
        platform: 'testCRM',
        accessToken: 'api-key',
        platformAdditionalInfo: {}
      };

      connectorRegistry.getConnector.mockReturnValueOnce({
        getUserList: jest.fn(),
        getAuthType: jest.fn().mockResolvedValue('oauth'),
        getOauthInfo: jest.fn().mockResolvedValue({})
      });
      oauth.checkAndRefreshAccessToken.mockResolvedValueOnce(null);
      await expect(adminHandler.reinitializeUserMapping({
        user: {
          ...baseUser,
          hostname: 'crm.example.com'
        },
        hashedRcAccountId: 'hashed-reinit',
        rcExtensionList: []
      })).resolves.toMatchObject({
        successful: false,
        isRevokeUserSession: true
      });
    });

    test('reinitializeUserMapping remaps CRM users to matching RingCentral extensions with API-key auth', async () => {
      const baseUser = {
        platform: 'testCRM',
        accessToken: 'api-key',
        platformAdditionalInfo: {}
      };

      connectorRegistry.getConnector.mockReturnValueOnce({
        getUserList: jest.fn().mockResolvedValue([
          { id: 'crm-user-20', name: 'Matched User', email: 'matched@example.com' },
          { id: 'crm-user-21', name: 'Unmatched User', email: 'unmatched@example.com' }
        ]),
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn(() => 'encoded-key')
      });
      const result = await adminHandler.reinitializeUserMapping({
        user: baseUser,
        hashedRcAccountId: 'hashed-reinit',
        rcExtensionList: [
          { id: 'ext-20', firstName: 'Matched', lastName: 'User', email: 'matched@example.com', extensionNumber: '301' }
        ]
      });

      expect(result).toHaveLength(2);
      expect(result[0].rcUser[0].extensionId).toBe('ext-20');
      expect(result[1].rcUser).toEqual([]);
    });

    test('reinitializeUserMapping returns unsuccessful when mapping persistence fails', async () => {
      const baseUser = {
        platform: 'testCRM',
        accessToken: 'api-key',
        platformAdditionalInfo: {}
      };

      connectorRegistry.getConnector.mockReturnValueOnce({
        getUserList: jest.fn().mockResolvedValue([]),
        getAuthType: jest.fn().mockResolvedValue('apiKey'),
        getBasicAuth: jest.fn(() => 'encoded-key')
      });
      jest.spyOn(AdminConfigModel, 'create').mockRejectedValueOnce(new Error('write failed'));
      const failure = await adminHandler.reinitializeUserMapping({
        user: baseUser,
        hashedRcAccountId: 'hashed-reinit-fail',
        rcExtensionList: []
      });
      expect(failure.successful).toBe(false);
      AdminConfigModel.create.mockRestore();
    });
  });
});


export {};
