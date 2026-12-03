const originalEnableBullhornReport = process.env.ENABLE_BULLHORN_REPORT;

describe('lambda handlers', () => {
  const loadLambda = () => {
    jest.resetModules();
    jest.doMock('serverless-http', () => jest.fn(() => 'http-handler'));
    jest.doMock('../src/index', () => ({
      getServer: jest.fn(() => 'express-app')
    }));
    jest.doMock('@app-connect/core/lib/logger', () => ({
      info: jest.fn()
    }));
    jest.doMock('../src/connectors/bullhorn/report', () => ({
      sendMonthlyCsvReportByEmailWithSalesforceData: jest.fn().mockResolvedValue(undefined)
    }));
    jest.doMock('@app-connect/core/lib/cacheCleanup', () => ({
      clearExpiredCache: jest.fn().mockResolvedValue(7)
    }));
    jest.doMock('@app-connect/core/lib/migrateOAuthTokenStorage', () => ({
      migrateOAuthTokenSchema: jest.fn().mockResolvedValue(undefined),
      migrateOAuthTokenBatch: jest.fn().mockResolvedValue({ updated: 1, scanned: 2, nextAfterId: null }),
    }));

    return require('../src/lambda');
  };

  afterEach(() => {
    jest.dontMock('serverless-http');
    jest.dontMock('../src/index');
    jest.dontMock('@app-connect/core/lib/logger');
    jest.dontMock('../src/connectors/bullhorn/report');
    jest.dontMock('@app-connect/core/lib/cacheCleanup');
    jest.dontMock('@app-connect/core/lib/migrateOAuthTokenStorage');
    if (originalEnableBullhornReport === undefined) {
      delete process.env.ENABLE_BULLHORN_REPORT;
    } else {
      process.env.ENABLE_BULLHORN_REPORT = originalEnableBullhornReport;
    }
  });

  test('exports the serverless HTTP handler from the Express app', () => {
    const lambda = loadLambda();
    const serverlessHTTP = require('serverless-http');
    const { getServer } = require('../src/index');

    expect(getServer).toHaveBeenCalled();
    expect(serverlessHTTP).toHaveBeenCalledWith('express-app');
    expect(lambda.app).toBe('http-handler');
  });

  test('runs Bullhorn scheduled report only when enabled', async () => {
    process.env.ENABLE_BULLHORN_REPORT = 'true';
    const lambda = loadLambda();
    const bullhornReport = require('../src/connectors/bullhorn/report');

    await expect(lambda.bullhornScheduledReport()).resolves.toEqual({
      statusCode: 200,
      body: 'ok'
    });
    expect(bullhornReport.sendMonthlyCsvReportByEmailWithSalesforceData).toHaveBeenCalledTimes(1);
  });

  test('skips Bullhorn scheduled report when disabled', async () => {
    process.env.ENABLE_BULLHORN_REPORT = 'false';
    const lambda = loadLambda();
    const bullhornReport = require('../src/connectors/bullhorn/report');

    await expect(lambda.bullhornScheduledReport()).resolves.toEqual({
      statusCode: 200,
      body: 'ok'
    });
    expect(bullhornReport.sendMonthlyCsvReportByEmailWithSalesforceData).not.toHaveBeenCalled();
  });

  test('clears expired cache and returns deleted count', async () => {
    const lambda = loadLambda();

    await expect(lambda.clearExpiredCache()).resolves.toEqual({
      statusCode: 200,
      body: JSON.stringify({ deletedCount: 7 })
    });
  });

  test('validates migration input and returns only batch counts and cursor', async () => {
    const lambda = loadLambda();
    const migration = require('@app-connect/core/lib/migrateOAuthTokenStorage');

    await expect(lambda.migrateOAuthTokenStorage({ table: 'unknown' })).rejects.toThrow('Choose an OAuth token migration table');
    expect(migration.migrateOAuthTokenSchema).not.toHaveBeenCalled();
    await expect(lambda.migrateOAuthTokenStorage({ table: 'users', afterId: 'previous' })).resolves.toEqual({
      updated: 1, scanned: 2, nextAfterId: null,
    });
    expect(migration.migrateOAuthTokenSchema).toHaveBeenCalledTimes(1);
    expect(migration.migrateOAuthTokenBatch).toHaveBeenCalledWith({ table: 'users', afterId: 'previous' });
    expect(migration.migrateOAuthTokenSchema.mock.invocationCallOrder[0]).toBeLessThan(migration.migrateOAuthTokenBatch.mock.invocationCallOrder[0]);
  });

  test('does not return migration database errors to callers', async () => {
    const lambda = loadLambda();
    const migration = require('@app-connect/core/lib/migrateOAuthTokenStorage');
    migration.migrateOAuthTokenBatch.mockRejectedValueOnce(new Error('private SQL error details'));

    await expect(lambda.migrateOAuthTokenStorage({ table: 'users' })).rejects.toThrow(/^OAuth token storage migration failed$/);
  });

  test('migrates one exact user only when userId is passed by itself', async () => {
    const lambda = loadLambda();
    const migration = require('@app-connect/core/lib/migrateOAuthTokenStorage');
    migration.migrateOAuthTokenBatch.mockResolvedValueOnce({ updated: 1, scanned: 1, nextAfterId: null });

    await expect(lambda.migrateOAuthTokenStorage({ table: 'users', userId: '8017' })).rejects.toThrow('pass the exact userId by itself');
    await expect(lambda.migrateOAuthTokenStorage({ afterId: '8016', userId: '8017' })).rejects.toThrow('pass the exact userId by itself');
    await expect(lambda.migrateOAuthTokenStorage({ userId: '8017' })).resolves.toEqual({ updated: 1, scanned: 1, nextAfterId: null });
    expect(migration.migrateOAuthTokenBatch).toHaveBeenCalledTimes(1);
    expect(migration.migrateOAuthTokenBatch).toHaveBeenCalledWith({ table: 'users', userId: '8017' });
    expect(migration.migrateOAuthTokenSchema).not.toHaveBeenCalled();
  });
});

export {};
