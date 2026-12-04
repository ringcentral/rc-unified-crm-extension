const authHandler = require('../../handlers/auth');
const connectorRegistry = require('../../connector/registry');

// Mock the connector registry
jest.mock('../../connector/registry');
jest.mock('../../lib/oauth');
jest.mock('../../models/dynamo/connectorSchema', () => ({
  Connector: {
    getProxyConfig: jest.fn()
  }
}));
jest.mock('../../lib/ringcentral', () => ({
  RingCentral: jest.fn().mockImplementation(() => ({
    generateToken: jest.fn()
  }))
}));
jest.mock('../../handlers/admin', () => ({
  updateAdminRcTokens: jest.fn()
}));

const oauth = require('../../lib/oauth');
const { Connector } = require('../../models/dynamo/connectorSchema');
const { RingCentral } = require('../../lib/ringcentral');
const adminCore = require('../../handlers/admin');
const { AccountDataModel } = require('../../models/accountDataModel');
const { CacheModel } = require('../../models/cacheModel');
const { UserModel } = require('../../models/userModel');
const { encode, decoded } = require('../../lib/encode');
const { getHashValue } = require('../../lib/util');

describe('Auth Handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // Reset mocks
    jest.clearAllMocks();
    global.testUtils.resetConnectorRegistry();
    process.env = { ...originalEnv };
    process.env.APP_SERVER_SECRET_KEY = 'test-app-server-secret-key-123456';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('onApiKeyLogin', () => {
    afterEach(async () => {
      await AccountDataModel.destroy({ where: {} });
    });

    function mockManagedApiKeyManifest() {
      connectorRegistry.getManifest.mockReturnValue({
        platforms: {
          testCRM: {
            auth: {
              type: 'apiKey',
              apiKey: {
                page: {
                  content: [
                    { const: 'apiKey', required: true, managed: true, managedScope: 'user' },
                    { const: 'tenantId', required: true, managed: true, managedScope: 'account' }
                  ]
                }
              }
            }
          }
        }
      });
    }

    async function seedRecoverableManagedCredentials({ includeFailureRecord = false } = {}) {
      await AccountDataModel.create({
        rcAccountId: 'rc-account-recover',
        platformName: 'testCRM',
        dataKey: 'managed-auth-org',
        data: {
          fields: {
            tenantId: { version: 1, encrypted: true, value: encode(JSON.stringify('stored-tenant')) }
          }
        }
      });
      await AccountDataModel.create({
        rcAccountId: 'rc-account-recover',
        platformName: 'testCRM',
        dataKey: 'managed-auth-user:202',
        data: {
          rcExtensionId: '202',
          rcUserName: 'Agent 202',
          fields: {
            apiKey: { version: 1, encrypted: true, value: encode(JSON.stringify('stored-bad-key')) }
          }
        }
      });
      if (includeFailureRecord) {
        await AccountDataModel.create({
          rcAccountId: 'rc-account-recover',
          platformName: 'testCRM',
          dataKey: 'managed-auth-login-failure:202',
          data: {
            failedAt: '2026-04-07T00:00:00.000Z'
          }
        });
      }
    }

    function mockRecoveredUserConnector() {
      const mockConnector = global.testUtils.createMockConnector({
        getBasicAuth: jest.fn().mockReturnValue('encoded-manual-key'),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: {
            id: 'test-user-id',
            name: 'Recovered User',
            platformAdditionalInfo: {}
          },
          returnMessage: { messageType: 'success', message: 'ok' }
        })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      return mockConnector;
    }

    async function loginWithManualManagedValues() {
      return authHandler.onApiKeyLogin({
        platform: 'testCRM',
        hostname: 'test.example.com',
        rcAccountId: 'rc-account-recover',
        rcExtensionId: '202',
        additionalInfo: {
          apiKey: 'manual-good-key',
          tenantId: 'manual-tenant'
        }
      });
    }

    test('should handle successful API key login', async () => {
      // Arrange
      const mockUserInfo = {
        successful: true,
        platformUserInfo: {
          id: 'test-user-id',
          name: 'Test User',
          timezoneName: 'America/Los_Angeles',
          timezoneOffset: 0,
          platformAdditionalInfo: {}
        },
        returnMessage: {
          messageType: 'success',
          message: 'Login successful',
          ttl: 1000
        }
      };

      const mockConnector = global.testUtils.createMockConnector({
        getBasicAuth: jest.fn().mockReturnValue('dGVzdC1hcGkta2V5Og=='),
        getUserInfo: jest.fn().mockResolvedValue(mockUserInfo)
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const requestData = {
        platform: 'testCRM',
        hostname: 'test.example.com',
        apiKey: 'test-api-key',
        additionalInfo: {}
      };

      // Act
      const result = await authHandler.onApiKeyLogin(requestData);

      // Assert
      expect(result.userInfo).toBeDefined();
      expect(result.userInfo.id).toBe('test-user-id');
      expect(result.userInfo.name).toBe('Test User');
      expect(result.returnMessage).toEqual(mockUserInfo.returnMessage);
      expect(mockConnector.getBasicAuth).toHaveBeenCalledWith({ apiKey: 'test-api-key' });
      expect(mockConnector.getUserInfo).toHaveBeenCalledWith({
        authHeader: 'Basic dGVzdC1hcGkta2V5Og==',
        hostname: 'test.example.com',
        additionalInfo: { apiKey: 'test-api-key' },
        apiKey: 'test-api-key',
        platform: 'testCRM',
        proxyId: undefined
      });
    });

    test('should handle failed API key login', async () => {
      // Arrange
      const mockUserInfo = {
        successful: false,
        platformUserInfo: null,
        returnMessage: {
          messageType: 'error',
          message: 'Invalid API key',
          ttl: 3000
        }
      };

      const mockConnector = global.testUtils.createMockConnector({
        getBasicAuth: jest.fn().mockReturnValue('dGVzdC1hcGkta2V5Og=='),
        getUserInfo: jest.fn().mockResolvedValue(mockUserInfo)
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const requestData = {
        platform: 'testCRM',
        hostname: 'test.example.com',
        apiKey: 'invalid-api-key',
        additionalInfo: {}
      };

      // Act
      const result = await authHandler.onApiKeyLogin(requestData);

      // Assert
      expect(result.userInfo).toBeNull();
      expect(result.returnMessage).toEqual(mockUserInfo.returnMessage);
    });

    test('should mark managed auth auto-login failure so the next attempt can fall back to manual auth', async () => {
      connectorRegistry.getManifest.mockReturnValue({
        platforms: {
          testCRM: {
            auth: {
              type: 'apiKey',
              apiKey: {
                page: {
                  content: [
                    { const: 'tenantId', required: true, managed: true, managedScope: 'account' },
                    { const: 'apiKey', required: true, managed: true, managedScope: 'user' }
                  ]
                }
              }
            }
          }
        }
      });

      await AccountDataModel.create({
        rcAccountId: 'rc-account-fail',
        platformName: 'testCRM',
        dataKey: 'managed-auth-org',
        data: {
          fields: {
            tenantId: { version: 1, encrypted: true, value: encode(JSON.stringify('tenant-1')) }
          }
        }
      });
      await AccountDataModel.create({
        rcAccountId: 'rc-account-fail',
        platformName: 'testCRM',
        dataKey: 'managed-auth-user:101',
        data: {
          rcExtensionId: '101',
          rcUserName: 'Agent 101',
          fields: {
            apiKey: { version: 1, encrypted: true, value: encode(JSON.stringify('bad-stored-key')) }
          }
        }
      });

      const mockConnector = global.testUtils.createMockConnector({
        getBasicAuth: jest.fn().mockReturnValue('encoded-bad-key'),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: false,
          platformUserInfo: null,
          returnMessage: {
            messageType: 'error',
            message: 'Invalid API key',
            ttl: 3000
          }
        })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await authHandler.onApiKeyLogin({
        platform: 'testCRM',
        hostname: 'test.example.com',
        rcAccountId: 'rc-account-fail',
        rcExtensionId: '101',
        additionalInfo: {}
      });

      expect(result.userInfo).toBeNull();
      const failureRecord = await AccountDataModel.findOne({
        where: {
          rcAccountId: 'rc-account-fail',
          platformName: 'testCRM',
          dataKey: 'managed-auth-login-failure:101'
        }
      });
      expect(failureRecord).not.toBeNull();
    });

    test('should merge stored org managed auth values into additionalInfo', async () => {
      connectorRegistry.getManifest.mockReturnValue({
        platforms: {
          testCRM: {
            auth: {
              type: 'apiKey',
              apiKey: {
                page: {
                  content: [
                    { const: 'apiKey', required: true, managed: true, managedScope: 'account' },
                    { const: 'tenantId', required: true, managed: true, managedScope: 'account' },
                    { const: 'userToken', required: true }
                  ]
                }
              }
            }
          }
        }
      });
      await AccountDataModel.create({
        rcAccountId: 'rc-account-1',
        platformName: 'testCRM',
        dataKey: 'managed-auth-org',
        data: {
          fields: {
            apiKey: { version: 1, encrypted: true, value: encode(JSON.stringify('stored-api-key')) },
            tenantId: { version: 1, encrypted: true, value: encode(JSON.stringify('tenant-1')) }
          }
        }
      });

      const mockUserInfo = {
        successful: true,
        platformUserInfo: {
          id: 'test-user-id',
          name: 'Test User',
          platformAdditionalInfo: {}
        },
        returnMessage: { messageType: 'success', message: 'ok' }
      };
      const mockConnector = global.testUtils.createMockConnector({
        getBasicAuth: jest.fn().mockReturnValue('encoded-shared'),
        getUserInfo: jest.fn().mockResolvedValue(mockUserInfo)
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      await authHandler.onApiKeyLogin({
        platform: 'testCRM',
        hostname: 'test.example.com',
        rcAccountId: 'rc-account-1',
        additionalInfo: { userToken: 'user-token-1' }
      });

      expect(mockConnector.getBasicAuth).toHaveBeenCalledWith({ apiKey: 'stored-api-key' });
      expect(mockConnector.getUserInfo).toHaveBeenCalledWith(expect.objectContaining({
        additionalInfo: expect.objectContaining({
          apiKey: 'stored-api-key',
          tenantId: 'tenant-1',
          userToken: 'user-token-1'
        })
      }));
    });

    test('should persist submitted account and user managed values after an admin login succeeds', async () => {
      connectorRegistry.getManifest.mockReturnValue({
        platforms: {
          testCRM: {
            auth: {
              type: 'apiKey',
              apiKey: {
                page: {
                  content: [
                    { const: 'companyId', required: true, managed: true, managedScope: 'account' },
                    {
                      const: 'userToken',
                      required: true,
                      managed: true,
                      managedScope: 'user',
                      managedFieldType: 'dynamic'
                    }
                  ]
                }
              }
            }
          }
        }
      });

      const mockConnector = global.testUtils.createMockConnector({
        getBasicAuth: jest.fn(),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: {
            id: 'test-user-id',
            name: 'Test User',
            platformAdditionalInfo: {}
          },
          returnMessage: { messageType: 'success', message: 'ok' }
        })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await authHandler.onApiKeyLogin({
        platform: 'testCRM',
        hostname: 'test.example.com',
        rcAccountId: 'rc-account-2',
        rcExtensionId: 'rc-extension-2',
        canPersistManagedAuth: true,
        additionalInfo: {
          companyId: 'company-123',
          userToken: 'user-token-1'
        }
      });

      expect(result.userInfo).not.toBeNull();
      expect(mockConnector.getUserInfo).toHaveBeenCalledWith(expect.objectContaining({
        additionalInfo: expect.objectContaining({
          companyId: 'company-123',
          userToken: 'user-token-1'
        })
      }));
      const orgRecord = await AccountDataModel.findOne({
        where: {
          rcAccountId: 'rc-account-2',
          platformName: 'testCRM',
          dataKey: 'managed-auth-org'
        }
      });
      const userRecord = await AccountDataModel.findOne({
        where: {
          rcAccountId: 'rc-account-2',
          platformName: 'testCRM',
          dataKey: 'managed-auth-user:rc-extension-2'
        }
      });
      expect(JSON.parse(decoded(orgRecord.data.fields.companyId.value))).toBe('company-123');
      expect(JSON.parse(decoded(userRecord.data.fields.userToken.value))).toBe('user-token-1');
    });

    test('should not persist submitted managed auth values from end users', async () => {
      connectorRegistry.getManifest.mockReturnValue({
        platforms: {
          testCRM: {
            auth: {
              type: 'apiKey',
              apiKey: {
                page: {
                  content: [
                    { const: 'companyId', required: false, managed: true, managedScope: 'account' },
                    { const: 'userToken', required: true }
                  ]
                }
              }
            }
          }
        }
      });

      const mockUserInfo = {
        successful: true,
        platformUserInfo: {
          id: 'test-user-id',
          name: 'Test User',
          platformAdditionalInfo: {}
        },
        returnMessage: { messageType: 'success', message: 'ok' }
      };
      const mockConnector = global.testUtils.createMockConnector({
        getBasicAuth: jest.fn().mockReturnValue('encoded'),
        getUserInfo: jest.fn().mockResolvedValue(mockUserInfo)
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      await authHandler.onApiKeyLogin({
        platform: 'testCRM',
        hostname: 'test.example.com',
        rcAccountId: 'rc-account-2',
        additionalInfo: {
          companyId: 'company-123',
          userToken: 'user-token-1'
        }
      });

      expect(mockConnector.getUserInfo).toHaveBeenCalledWith(expect.objectContaining({
        additionalInfo: expect.objectContaining({
          companyId: 'company-123',
          userToken: 'user-token-1'
        })
      }));

      const stored = await AccountDataModel.findOne({
        where: {
          rcAccountId: 'rc-account-2',
          platformName: 'testCRM',
          dataKey: 'managed-auth-org'
        }
      });
      expect(stored).toBeNull();
    });

    test('should allow manual fallback values to override stored managed credentials', async () => {
      mockManagedApiKeyManifest();
      await seedRecoverableManagedCredentials({ includeFailureRecord: true });
      const mockConnector = mockRecoveredUserConnector();

      const result = await loginWithManualManagedValues();

      expect(result.userInfo).not.toBeNull();
      expect(mockConnector.getBasicAuth).toHaveBeenCalledWith({ apiKey: 'manual-good-key' });
      expect(mockConnector.getUserInfo).toHaveBeenCalledWith(expect.objectContaining({
        additionalInfo: {
          apiKey: 'manual-good-key',
          tenantId: 'manual-tenant'
        }
      }));
    });

    test('should clear managed auth failure state after successful manual fallback login', async () => {
      mockManagedApiKeyManifest();
      await seedRecoverableManagedCredentials({ includeFailureRecord: true });
      mockRecoveredUserConnector();

      const result = await loginWithManualManagedValues();

      expect(result.userInfo).not.toBeNull();

      const failureRecord = await AccountDataModel.findOne({
        where: {
          rcAccountId: 'rc-account-recover',
          platformName: 'testCRM',
          dataKey: 'managed-auth-login-failure:202'
        }
      });
      expect(failureRecord).toBeNull();
    });

    test('should return warning when required auth fields are missing', async () => {
      connectorRegistry.getManifest.mockReturnValue({
        platforms: {
          testCRM: {
            auth: {
              type: 'apiKey',
              apiKey: {
                page: {
                  content: [
                    { const: 'tenantId', required: true, managed: true, managedScope: 'account' },
                    { const: 'userToken', required: true }
                  ]
                }
              }
            }
          }
        }
      });

      const mockConnector = global.testUtils.createMockConnector({
        getBasicAuth: jest.fn(),
        getUserInfo: jest.fn()
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const result = await authHandler.onApiKeyLogin({
        platform: 'testCRM',
        hostname: 'test.example.com',
        rcAccountId: 'rc-account-4',
        additionalInfo: {}
      });

      expect(result.userInfo).toBeNull();
      expect(result.returnMessage).toEqual({
        messageType: 'warning',
        message: 'Missing required authentication fields.',
        ttl: 3000,
        missingRequiredFieldConsts: ['tenantId', 'userToken']
      });
      expect(mockConnector.getBasicAuth).not.toHaveBeenCalled();
      expect(mockConnector.getUserInfo).not.toHaveBeenCalled();
    });

    test('should throw error when connector not found', async () => {
      // Arrange
      connectorRegistry.getConnector.mockImplementation(() => {
        throw new Error('Connector not found for platform: testCRM');
      });

      const requestData = {
        platform: 'testCRM',
        hostname: 'test.example.com',
        apiKey: 'test-api-key',
        additionalInfo: {}
      };

      // Act & Assert
      await expect(authHandler.onApiKeyLogin(requestData))
        .rejects.toThrow('Connector not found for platform: testCRM');
    });
  });

  describe('authValidation', () => {
    test('should validate user authentication successfully', async () => {
      // Arrange
      const mockUser = global.testUtils.createMockUser();
      const mockValidationResponse = {
        successful: true,
        returnMessage: {
          messageType: 'success',
          message: 'Authentication valid',
          ttl: 1000
        },
        status: 200
      };

      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({}),
        authValidation: jest.fn().mockResolvedValue(mockValidationResponse)
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Mock UserModel.findOne to return a user
      const { UserModel } = require('../../models/userModel');
      jest.spyOn(UserModel, 'findOne').mockResolvedValue(mockUser);

      // Mock oauth.checkAndRefreshAccessToken
      const oauth = require('../../lib/oauth');
      jest.spyOn(oauth, 'checkAndRefreshAccessToken').mockResolvedValue(mockUser);

      const requestData = {
        platform: 'testCRM',
        userId: 'test-user-id'
      };

      // Act
      const result = await authHandler.authValidation(requestData);

      // Assert
      expect(result).toEqual({
        ...mockValidationResponse,
        failReason: ''
      });
      expect(mockConnector.authValidation).toHaveBeenCalledWith({ user: mockUser });
    });

    test('should handle user not found in database', async () => {
      // Arrange
      const mockConnector = global.testUtils.createMockConnector();
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Mock UserModel.findOne to return null (user not found)
      const { UserModel } = require('../../models/userModel');
      jest.spyOn(UserModel, 'findOne').mockResolvedValue(null);

      const requestData = {
        platform: 'testCRM',
        userId: 'non-existent-user'
      };

      // Act
      const result = await authHandler.authValidation(requestData);

      // Assert
      expect(result).toEqual({
        successful: false,
        status: 404,
        failReason: 'App Connect. User not found in database'
      });
    });

    test('should handle validation failure', async () => {
      // Arrange
      const mockUser = global.testUtils.createMockUser();
      const mockValidationResponse = {
        successful: false,
        returnMessage: {
          messageType: 'error',
          message: 'Authentication failed',
          ttl: 3000
        },
        status: 401
      };

      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({}),
        authValidation: jest.fn().mockResolvedValue(mockValidationResponse)
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      // Mock UserModel.findOne to return a user
      const { UserModel } = require('../../models/userModel');
      jest.spyOn(UserModel, 'findOne').mockResolvedValue(mockUser);

      // Mock oauth.checkAndRefreshAccessToken
      const oauth = require('../../lib/oauth');
      jest.spyOn(oauth, 'checkAndRefreshAccessToken').mockResolvedValue(mockUser);

      const requestData = {
        platform: 'testCRM',
        userId: 'test-user-id'
      };

      // Act
      const result = await authHandler.authValidation(requestData);

      // Assert
      expect(result).toEqual({
        ...mockValidationResponse,
        failReason: 'CRM. API failed'
      });
      expect(result.successful).toBe(false);
    });
  });

  describe('onOAuthCallback', () => {
    const mockOAuthApp = {
      code: {
        getToken: jest.fn()
      }
    };

    beforeEach(() => {
      oauth.getOAuthApp.mockReturnValue(mockOAuthApp);
    });

    afterEach(async () => {
      await AccountDataModel.destroy({ where: {} });
      await CacheModel.destroy({ where: {} });
    });

    test('should handle successful OAuth callback', async () => {
      // Arrange
      const mockUserInfo = {
        successful: true,
        platformUserInfo: {
          id: 'oauth-user-id',
          name: 'OAuth User',
          timezoneName: 'America/New_York',
          timezoneOffset: -300,
          platformAdditionalInfo: {}
        },
        returnMessage: {
          messageType: 'success',
          message: 'Connected successfully'
        }
      };

      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({
          clientId: 'client-id',
          clientSecret: 'client-secret',
          accessTokenUri: 'https://api.example.com/oauth/token',
          authorizationUri: 'https://api.example.com/oauth/authorize'
        }),
        getUserInfo: jest.fn().mockResolvedValue(mockUserInfo)
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'new-access-token',
        refreshToken: 'new-refresh-token',
        expires: new Date()
      });

      const requestData = {
        platform: 'testCRM',
        hostname: 'api.example.com',
        tokenUrl: 'https://api.example.com/oauth/token',
        verifiedRcAccountId: 'rc-account-123',
        query: {
          callbackUri: 'https://app.example.com/callback?code=auth-code-123',
          rcAccountId: 'rc-account-123'
        }
      };

      // Act
      const result = await authHandler.onOAuthCallback(requestData);

      // Assert
      expect(result.userInfo).toBeDefined();
      expect(result.userInfo.id).toBe('oauth-user-id');
      expect(oauth.getOAuthApp).toHaveBeenCalled();
      expect(mockOAuthApp.code.getToken).toHaveBeenCalled();
    });

    test.each([
      ['bullhorn', true],
      ['testCRM', false]
    ])('should use redirect-following token request only for bullhorn (%s)', async (platform, expected) => {
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({
          clientId: 'client-id',
          clientSecret: 'client-secret',
          accessTokenUri: 'https://api.example.com/oauth/token'
        }),
        getUserInfo: jest.fn().mockResolvedValue({ successful: false, returnMessage: { messageType: 'danger', message: 'stop' } })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      oauth.useRedirectFollowingRequest.mockImplementation((app) => app);
      mockOAuthApp.code.getToken.mockResolvedValue({ accessToken: 'token', refreshToken: 'refresh', expires: new Date() });

      await authHandler.onOAuthCallback({
        platform,
        hostname: 'api.example.com',
        tokenUrl: 'https://api.example.com/oauth/token',
        verifiedRcAccountId: 'rc-account-123',
        query: { callbackUri: 'https://app.example.com/callback?code=auth-code-123', rcAccountId: 'rc-account-123' }
      });

      if (expected) {
        expect(oauth.useRedirectFollowingRequest).toHaveBeenCalledWith(mockOAuthApp);
      } else {
        expect(oauth.useRedirectFollowingRequest).not.toHaveBeenCalled();
      }
    });

    test('should return fail message when oauthInfo has error', async () => {
      // Arrange
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({
          failMessage: 'OAuth configuration not found'
        })
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const requestData = {
        platform: 'testCRM',
        hostname: 'api.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-123',
        query: { callbackUri: 'https://app.example.com/callback', rcAccountId: 'rc-123' }
      };

      // Act
      const result = await authHandler.onOAuthCallback(requestData);

      // Assert
      expect(result.userInfo).toBeNull();
      expect(result.returnMessage.messageType).toBe('danger');
      expect(result.returnMessage.message).toBe('OAuth configuration not found');
    });

    test('should handle failed user info retrieval', async () => {
      // Arrange
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({ clientId: 'id', clientSecret: 'secret' }),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: false,
          returnMessage: { messageType: 'error', message: 'User not authorized' }
        })
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const requestData = {
        platform: 'testCRM',
        hostname: 'api.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-123',
        query: { callbackUri: 'https://app.example.com/callback', rcAccountId: 'rc-123' }
      };

      // Act
      const result = await authHandler.onOAuthCallback(requestData);

      // Assert
      expect(result.userInfo).toBeNull();
      expect(result.returnMessage.message).toBe('User not authorized');
    });

    test('should return a generic failure when saving OAuth user info fails', async () => {
      const { UserModel } = require('../../models/userModel');
      const createSpy = jest.spyOn(UserModel, 'create').mockRejectedValueOnce(
        new Error('sensitive database details')
      );
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({ clientId: 'id', clientSecret: 'secret' }),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id: 'oauth-db-failure', name: 'OAuth User' },
          returnMessage: { messageType: 'success', message: 'Connected successfully' }
        })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const result = await authHandler.onOAuthCallback({
        platform: 'testCRM',
        hostname: 'api.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-123',
        query: { callbackUri: 'https://app.example.com/callback', rcAccountId: 'rc-123' }
      });

      expect(createSpy).toHaveBeenCalled();
      expect(result).toEqual({
        userInfo: null,
        successful: false,
        returnMessage: {
          message: 'Database operation failed',
          messageType: 'warning',
          ttl: 5000
        }
      });
      expect(JSON.stringify(result)).not.toContain('sensitive database details');
    });

    test('should handle proxyId in OAuth callback', async () => {
      // Arrange
      const proxyConfig = { name: 'Proxy Config', settings: {} };
      Connector.getProxyConfig.mockResolvedValue(proxyConfig);

      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({ clientId: 'id', clientSecret: 'secret' }),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id: 'proxy-user', name: 'Proxy User' },
          returnMessage: { messageType: 'success', message: 'OK' }
        })
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const requestData = {
        platform: 'testCRM',
        hostname: 'api.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-123',
        query: {
          callbackUri: 'https://app.example.com/callback',
          proxyId: 'proxy-123',
          rcAccountId: 'rc-123'
        }
      };

      // Act
      await authHandler.onOAuthCallback(requestData);

      // Assert
      expect(Connector.getProxyConfig).toHaveBeenCalledWith('proxy-123');
    });

    test('should call postSaveUserInfo if platform implements it', async () => {
      // Arrange
      const postSaveResult = { id: 'user-id', name: 'User', extra: 'data' };
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({ clientId: 'id', clientSecret: 'secret' }),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id: 'user-id', name: 'User' },
          returnMessage: { messageType: 'success', message: 'OK' }
        }),
        postSaveUserInfo: jest.fn().mockResolvedValue(postSaveResult)
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const requestData = {
        platform: 'testCRM',
        hostname: 'api.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-123',
        query: { callbackUri: 'https://app.example.com/callback', rcAccountId: 'rc-123' }
      };

      // Act
      const result = await authHandler.onOAuthCallback(requestData);

      // Assert
      expect(mockConnector.postSaveUserInfo).toHaveBeenCalled();
      expect(result.userInfo).toEqual(postSaveResult);
    });

    test('should use overriding OAuth option if provided', async () => {
      // Arrange
      const overridingOption = { redirect_uri: 'custom-redirect' };
      const oauthInfo = { clientId: 'id', clientSecret: 'secret' };
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue(oauthInfo),
        getOverridingOAuthOption: jest.fn().mockReturnValue(overridingOption),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id: 'user-id', name: 'User' },
          returnMessage: { messageType: 'success', message: 'OK' }
        })
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const requestData = {
        platform: 'testCRM',
        hostname: 'api.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-123',
        query: { callbackUri: 'https://app.example.com/callback?code=code123&state=platform%3DtestCRM', rcAccountId: 'rc-123' }
      };

      // Act
      await authHandler.onOAuthCallback(requestData);

      // Assert
      expect(mockConnector.getOverridingOAuthOption).toHaveBeenCalledWith({
        code: 'code123',
        oauthInfo: { clientId: 'id', clientSecret: 'secret' },
        state: 'platform=testCRM'
      });
      expect(mockOAuthApp.code.getToken).toHaveBeenCalledWith(
        expect.any(String),
        overridingOption
      );
    });

    test('should use pending managed OAuth info and promote it after successful callback', async () => {
      await CacheModel.create({
        id: 'rc-managed-managed-oauth-account',
        status: 'pending',
        userId: 'rc-managed',
        cacheKey: 'managed-oauth-account',
        expiry: new Date(Date.now() + 60000),
        data: {
          fields: {
            clientId: { version: 1, encrypted: true, value: encode(JSON.stringify('managed-client-id')) },
            clientSecret: { version: 1, encrypted: true, value: encode(JSON.stringify('managed-client-secret')) },
            accessTokenUri: { version: 1, encrypted: true, value: encode(JSON.stringify('https://managed.example.com/token')) },
            authorizationUri: { version: 1, encrypted: true, value: encode(JSON.stringify('https://managed.example.com/authorize')) },
            redirectUri: { version: 1, encrypted: true, value: encode(JSON.stringify('https://ringcentral.github.io/ringcentral-embeddable/redirect.html')) },
            hostname: { version: 1, encrypted: true, value: encode(JSON.stringify('managed.example.com')) }
          }
        }
      });

      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn(),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id: 'managed-oauth-user', name: 'Managed OAuth User' },
          returnMessage: { messageType: 'success', message: 'OK' }
        })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const result = await authHandler.onOAuthCallback({
        platform: 'testCRM',
        hostname: 'old.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-managed',
        query: {
          callbackUri: 'https://app.example.com/callback?code=code123',
          rcAccountId: 'rc-managed'
        }
      });

      expect(result.userInfo.id).toBe('managed-oauth-user');
      expect(mockConnector.getOauthInfo).toHaveBeenCalledWith(expect.objectContaining({
        hostname: 'managed.example.com',
        rcAccountId: 'rc-managed'
      }));
      expect(oauth.getOAuthApp).toHaveBeenCalledWith(expect.objectContaining({
        clientId: 'managed-client-id',
        clientSecret: 'managed-client-secret',
        accessTokenUri: 'https://managed.example.com/token',
        authorizationUri: 'https://managed.example.com/authorize'
      }));
      expect(mockConnector.getUserInfo).toHaveBeenCalledWith(expect.objectContaining({
        hostname: 'managed.example.com',
        tokenUrl: 'https://managed.example.com/token'
      }));
      const promoted = await AccountDataModel.findOne({
        where: {
          rcAccountId: 'rc-managed',
          platformName: 'testCRM',
          dataKey: 'managed-oauth-account'
        }
      });
      expect(promoted).not.toBeNull();
      const pending = await CacheModel.findByPk('rc-managed-managed-oauth-account');
      expect(pending).toBeNull();
    });

    const createPendingManagedOAuth = async (rcAccountId) => {
      const encrypt = (value) => ({ version: 1, encrypted: true, value: encode(JSON.stringify(value)) });
      await CacheModel.create({
        id: rcAccountId + '-managed-oauth-account',
        status: 'pending',
        userId: rcAccountId,
        cacheKey: 'managed-oauth-account',
        expiry: new Date(Date.now() + 60000),
        data: {
          fields: {
            clientId: encrypt('managed-client-id'),
            clientSecret: encrypt('managed-client-secret'),
            accessTokenUri: encrypt('https://managed.service-now.com/oauth_token.do'),
            authorizationUri: encrypt('https://managed.service-now.com/oauth_auth.do'),
            redirectUri: encrypt('https://ringcentral.github.io/ringcentral-embeddable/redirect.html'),
            hostname: encrypt('managed.service-now.com')
          }
        }
      });
    };

    test.each([
      ['legacy', false],
      ['MCP', true],
    ])('%s OAuth keeps its connector credentials and does not promote pending browser configuration', async (kind, isFromMCP) => {
      const pendingAccount = 'rc-managed-browser-flow-' + kind;
      const verifiedRcAccountId = isFromMCP ? pendingAccount : undefined;
      const expectedOwner = verifiedRcAccountId ?? 'existing-rc-owner';
      await createPendingManagedOAuth(pendingAccount);
      const id = 'connector-oauth-user-' + kind;
      const oauthInfo = { clientId: 'connector-client', clientSecret: 'connector-secret' };
      if (!isFromMCP) {
        await UserModel.create({ id, platform: 'testCRM', rcAccountId: expectedOwner });
      }
      connectorRegistry.getConnector.mockReturnValue(global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue(oauthInfo),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id, name: 'CRM User' },
        }),
      }));
      mockOAuthApp.code.getToken.mockResolvedValue({ accessToken: 'token', refreshToken: 'refresh', expires: new Date() });

      const result = await authHandler.onOAuthCallback({
        platform: 'testCRM',
        isFromMCP,
        verifiedRcAccountId,
        query: { callbackUri: 'https://app.example.com/callback?code=code123', rcAccountId: pendingAccount }
      });

      expect(result.userInfo.id).toBe(id);
      expect(oauth.getOAuthApp).toHaveBeenCalledWith(oauthInfo);
      expect((await UserModel.findByPk(id)).rcAccountId).toBe(expectedOwner);
      expect(await CacheModel.findByPk(pendingAccount + '-managed-oauth-account')).not.toBeNull();
    });

    test.each([
      ['another RingCentral account owns the connection', 'old-rc-account'],
      ['the connection has no owner yet', null],
      ['the same RingCentral account owns the connection', 'new-rc-account'],
    ])('verified OAuth callback binds the CRM user to the verified account when %s', async (_name, existingOwner) => {
      const id = 'takeover-user-' + String(existingOwner);
      await UserModel.create({
        id,
        platform: 'testCRM',
        accessToken: 'old-token',
        refreshToken: 'old-refresh',
        rcAccountId: existingOwner
      });
      connectorRegistry.getConnector.mockReturnValue(global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({ clientId: 'client', clientSecret: 'secret' }),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id, name: 'CRM User' },
        }),
      }));
      mockOAuthApp.code.getToken.mockResolvedValue({ accessToken: 'new-token', refreshToken: 'new-refresh', expires: new Date() });

      const result = await authHandler.onOAuthCallback({
        platform: 'testCRM',
        verifiedRcAccountId: 'new-rc-account',
        query: { callbackUri: 'https://app.example.com/callback?code=code123', rcAccountId: 'new-rc-account' }
      });

      expect(result.userInfo.id).toBe(id);
      const saved = await UserModel.findByPk(id);
      expect(saved.rcAccountId).toBe('new-rc-account');
      expect(saved.accessToken).toBe('new-token');
      expect(saved.refreshToken).toBe('new-refresh');
    });

    test('should keep connector tokenEndpointAuthMethod when managed OAuth values are present', async () => {
      await createPendingManagedOAuth('rc-managed-post');
      const getOverridingOAuthOption = jest.fn().mockImplementation(({ oauthInfo }) => (
        oauthInfo?.tokenEndpointAuthMethod === 'client_secret_post'
          ? { body: { client_id: oauthInfo.clientId, client_secret: oauthInfo.clientSecret }, headers: { Authorization: undefined } }
          : null
      ));
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({
          clientId: 'connector-client-id',
          clientSecret: 'connector-client-secret',
          accessTokenUri: 'https://connector.example.com/token',
          redirectUri: 'https://connector.example.com/redirect',
          tokenEndpointAuthMethod: 'client_secret_post'
        }),
        getOverridingOAuthOption,
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id: 'managed-post-user', name: 'Managed Post User' },
          returnMessage: { messageType: 'success', message: 'OK' }
        })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const result = await authHandler.onOAuthCallback({
        platform: 'testCRM',
        hostname: 'old.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-managed-post',
        query: {
          callbackUri: 'https://app.example.com/callback?code=code123',
          rcAccountId: 'rc-managed-post',
          proxyId: 'proxy-1'
        }
      });

      expect(result.userInfo.id).toBe('managed-post-user');
      // Managed values win for credentials/endpoints, connector value kept for auth method
      const expectedOauthInfo = {
        clientId: 'managed-client-id',
        clientSecret: 'managed-client-secret',
        accessTokenUri: 'https://managed.service-now.com/oauth_token.do',
        authorizationUri: 'https://managed.service-now.com/oauth_auth.do',
        redirectUri: 'https://ringcentral.github.io/ringcentral-embeddable/redirect.html',
        hostname: 'managed.service-now.com',
        tokenEndpointAuthMethod: 'client_secret_post'
      };
      expect(oauth.getOAuthApp).toHaveBeenCalledWith(expectedOauthInfo);
      expect(getOverridingOAuthOption).toHaveBeenCalledWith(expect.objectContaining({
        code: 'code123',
        oauthInfo: expectedOauthInfo
      }));
      expect(mockOAuthApp.code.getToken).toHaveBeenCalledWith(
        expect.any(String),
        {
          body: { client_id: 'managed-client-id', client_secret: 'managed-client-secret' },
          headers: { Authorization: undefined }
        }
      );
      const promoted = await AccountDataModel.findOne({
        where: { rcAccountId: 'rc-managed-post', platformName: 'testCRM', dataKey: 'managed-oauth-account' }
      });
      expect(promoted).not.toBeNull();
    });

    test('should ignore connector failMessage when managed OAuth values are present', async () => {
      await createPendingManagedOAuth('rc-managed-fail');
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockResolvedValue({
          failMessage: 'Proxy config missing',
          tokenEndpointAuthMethod: 'client_secret_post'
        }),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id: 'managed-fail-user', name: 'Managed Fail User' },
          returnMessage: { messageType: 'success', message: 'OK' }
        })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const result = await authHandler.onOAuthCallback({
        platform: 'testCRM',
        hostname: 'old.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-managed-fail',
        query: {
          callbackUri: 'https://app.example.com/callback?code=code123',
          rcAccountId: 'rc-managed-fail'
        }
      });

      expect(result.userInfo.id).toBe('managed-fail-user');
      const oauthInfoArg = oauth.getOAuthApp.mock.calls[0][0];
      expect(oauthInfoArg).toEqual(expect.objectContaining({
        clientId: 'managed-client-id',
        tokenEndpointAuthMethod: 'client_secret_post'
      }));
      expect(oauthInfoArg.failMessage).toBeUndefined();
    });

    test('should fall back to managed OAuth values when connector getOauthInfo throws', async () => {
      await createPendingManagedOAuth('rc-managed-throw');
      const mockConnector = global.testUtils.createMockConnector({
        getOauthInfo: jest.fn().mockRejectedValue(new Error('config lookup failed')),
        getUserInfo: jest.fn().mockResolvedValue({
          successful: true,
          platformUserInfo: { id: 'managed-throw-user', name: 'Managed Throw User' },
          returnMessage: { messageType: 'success', message: 'OK' }
        })
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);
      mockOAuthApp.code.getToken.mockResolvedValue({
        accessToken: 'token',
        refreshToken: 'refresh',
        expires: new Date()
      });

      const result = await authHandler.onOAuthCallback({
        platform: 'testCRM',
        hostname: 'old.example.com',
        tokenUrl: '',
        verifiedRcAccountId: 'rc-managed-throw',
        query: {
          callbackUri: 'https://app.example.com/callback?code=code123',
          rcAccountId: 'rc-managed-throw'
        }
      });

      expect(result.userInfo.id).toBe('managed-throw-user');
      expect(oauth.getOAuthApp).toHaveBeenCalledWith(expect.objectContaining({
        clientId: 'managed-client-id',
        clientSecret: 'managed-client-secret',
        accessTokenUri: 'https://managed.service-now.com/oauth_token.do'
      }));
    });
  });

  describe('getLicenseStatus', () => {
    test('should return license status from platform module', async () => {
      // Arrange
      const mockUser = global.testUtils.createMockUser({ id: 'user-123' });
      const mockLicenseStatus = {
        isValid: true,
        expiresAt: '2025-12-31',
        features: ['call_logging', 'sms_logging']
      };

      const mockConnector = global.testUtils.createMockConnector({
        getLicenseStatus: jest.fn().mockResolvedValue(mockLicenseStatus)
      });

      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const { UserModel } = require('../../models/userModel');
      jest.spyOn(UserModel, 'findByPk').mockResolvedValue(mockUser);

      // Act
      const result = await authHandler.getLicenseStatus({
        userId: 'user-123',
        platform: 'testCRM'
      });

      // Assert
      expect(result).toEqual(mockLicenseStatus);
      expect(mockConnector.getLicenseStatus).toHaveBeenCalledWith({
        userId: 'user-123',
        platform: 'testCRM',
        user: mockUser
      });
    });

    test('should return invalid license status when user not found', async () => {
      // Arrange
      const mockConnector = global.testUtils.createMockConnector({
        getLicenseStatus: jest.fn()
      });
      connectorRegistry.getConnector.mockReturnValue(mockConnector);

      const { UserModel } = require('../../models/userModel');
      jest.spyOn(UserModel, 'findByPk').mockResolvedValue(null);

      // Act
      const result = await authHandler.getLicenseStatus({
        userId: 'missing-user',
        platform: 'testCRM'
      });

      // Assert
      expect(result).toEqual({
        isLicenseValid: false,
        licenseStatus: 'Invalid (User not found)',
        licenseStatusDescription: ''
      });
      expect(connectorRegistry.getConnector).not.toHaveBeenCalled();
      expect(mockConnector.getLicenseStatus).not.toHaveBeenCalled();
    });
  });

  describe('onRingcentralOAuthCallback', () => {
    beforeEach(() => {
      process.env.RINGCENTRAL_SERVER = 'https://platform.ringcentral.com';
      process.env.RINGCENTRAL_CLIENT_ID = 'rc-client-id';
      process.env.RINGCENTRAL_CLIENT_SECRET = 'rc-client-secret';
      process.env.APP_SERVER = 'https://app.example.com';
    });

    test('should handle successful RingCentral OAuth callback', async () => {
      // Arrange
      process.env.HASH_KEY = 'test-hash-key';
      const rcAccountId = 'rc-account-id';
      const mockGenerateToken = jest.fn().mockResolvedValue({
        access_token: 'rc-access-token',
        refresh_token: 'rc-refresh-token',
        expire_time: Date.now() + 3600000
      });

      RingCentral.mockImplementation(() => ({
        generateToken: mockGenerateToken
      }));

      // Act
      await authHandler.onRingcentralOAuthCallback({
        code: 'rc-auth-code',
        rcAccountId
      });

      // Assert
      expect(RingCentral).toHaveBeenCalledWith({
        server: 'https://platform.ringcentral.com',
        clientId: 'rc-client-id',
        clientSecret: 'rc-client-secret',
        redirectUri: 'https://app.example.com/ringcentral/oauth/callback'
      });
      expect(mockGenerateToken).toHaveBeenCalledWith({ code: 'rc-auth-code' });
      expect(adminCore.updateAdminRcTokens).toHaveBeenCalledWith({
        hashedRcAccountId: getHashValue(rcAccountId, 'test-hash-key'),
        adminAccessToken: 'rc-access-token',
        adminRefreshToken: 'rc-refresh-token',
        adminTokenExpiry: expect.any(Number)
      });
    });

    test('should return early if environment variables are not set', async () => {
      // Arrange
      delete process.env.RINGCENTRAL_SERVER;

      // Act
      const result = await authHandler.onRingcentralOAuthCallback({
        code: 'rc-auth-code',
        rcAccountId: 'hashed-rc-account-id'
      });

      // Assert
      expect(result).toBeUndefined();
      expect(RingCentral).not.toHaveBeenCalled();
    });
  });
});


export {};
