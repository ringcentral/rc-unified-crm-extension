jest.mock('../lib/migrateMessageLogsSchema', () => ({
  migrateMessageLogsSchema: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../lib/migrateCallDownListSchema', () => ({
  migrateCallDownListSchema: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../lib/migrateCallLogsSchema', () => ({
  runCallLogsSchemaMigration: jest.fn(),
}));

const request = require('supertest');
const { ConnectionError } = require('sequelize');
const { createCoreApp, initializeCore } = require('../index');
const { UserModel } = require('../models/userModel');
const { sequelize } = require('../models/sequelize');
const { MessageLogModel } = require('../models/messageLogModel');
const { CallDownListModel } = require('../models/callDownListModel');
const { migrateMessageLogsSchema } = require('../lib/migrateMessageLogsSchema');
const { migrateCallDownListSchema } = require('../lib/migrateCallDownListSchema');
const { runCallLogsSchemaMigration } = require('../lib/migrateCallLogsSchema');

describe('initializeCore database setup', () => {
  const originalDisableSync = process.env.DISABLE_SYNC_DB_TABLE;

  afterEach(() => {
    if (originalDisableSync === undefined) {
      delete process.env.DISABLE_SYNC_DB_TABLE;
    }
    else {
      process.env.DISABLE_SYNC_DB_TABLE = originalDisableSync;
    }
  });

  test('shares one retry across concurrent requests and recovers the same app', async () => {
    delete process.env.DISABLE_SYNC_DB_TABLE;
    let now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    let resolveRetry = () => {};
    const retry = new Promise<void>(resolve => { resolveRetry = resolve; });
    const syncSpy = jest.spyOn(UserModel, 'sync')
      .mockRejectedValueOnce(new ConnectionError(new Error('Connection terminated unexpectedly')))
      .mockReturnValueOnce(retry);
    const app = createCoreApp({ skipAnalyticsInit: true });

    const failed = await request(app).get('/isAlive');
    expect(failed.status).toBe(503);
    expect(failed.headers['retry-after']).toBe('5');
    now = 4_000;
    const coolingDown = await request(app).get('/isAlive');
    expect(coolingDown.status).toBe(503);
    expect(coolingDown.headers['retry-after']).toBe('1');
    expect(syncSpy).toHaveBeenCalledTimes(1);

    now = 5_000;
    const concurrentRequestCount = 3;
    let entered = 0;
    let markRequestsEntered = () => {};
    const requestsEntered = new Promise<void>(resolve => { markRequestsEntered = resolve; });
    const responses = Promise.all(Array.from({ length: concurrentRequestCount }, () =>
      request((req, res) => {
        app(req, res);
        entered += 1;
        if (entered === concurrentRequestCount) {
          markRequestsEntered();
        }
      }).get('/isAlive').then(response => response)
    ));
    try {
      await Promise.race([requestsEntered, responses]);
      expect(entered).toBe(concurrentRequestCount);
      expect(syncSpy).toHaveBeenCalledTimes(2);
    } finally {
      resolveRetry();
      await responses;
    }

    expect((await responses).map(response => response.status)).toEqual([200, 200, 200]);
    const later = await request(app).get('/isAlive');
    expect(later.status).toBe(200);
    expect(later.text).toBe('OK');
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(runCallLogsSchemaMigration).toHaveBeenCalledTimes(1);
  });

  test('increases the cooldown for repeated transient failures up to 30 seconds', async () => {
    delete process.env.DISABLE_SYNC_DB_TABLE;
    let now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const reset = Object.assign(new Error('Socket disconnected'), { code: 'ECONNRESET' });
    const syncSpy = jest.spyOn(UserModel, 'sync').mockRejectedValue(new ConnectionError(reset));
    const app = createCoreApp({ skipAnalyticsInit: true });

    const delaysInSeconds = [5, 10, 20, 30, 30];
    for (const [index, delay] of delaysInSeconds.entries()) {
      const response = await request(app).get('/isAlive');
      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe(String(delay));
      expect(syncSpy).toHaveBeenCalledTimes(index + 1);
      now += delay * 1_000;
    }
  });

  test('keeps permanent initialization errors from retrying schema setup', async () => {
    delete process.env.DISABLE_SYNC_DB_TABLE;
    let now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const invalidPassword = Object.assign(new Error('Password authentication failed'), { code: '28P01' });
    const syncSpy = jest.spyOn(UserModel, 'sync').mockRejectedValue(new ConnectionError(invalidPassword));
    const app = createCoreApp({ skipAnalyticsInit: true });

    expect((await request(app).get('/isAlive')).status).toBe(503);
    now = 60_000;
    expect((await request(app).get('/isAlive')).status).toBe(503);
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  test('runs the messageLogs schema migration after syncing the table', async () => {
    delete process.env.DISABLE_SYNC_DB_TABLE;
    const syncSpy = jest.spyOn(MessageLogModel, 'sync');
    const callDownSyncSpy = jest.spyOn(CallDownListModel, 'sync');

    await initializeCore({ skipAnalyticsInit: true });

    expect(migrateMessageLogsSchema).toHaveBeenCalledWith(sequelize);
    expect(syncSpy.mock.invocationCallOrder[0])
      .toBeLessThan(migrateMessageLogsSchema.mock.invocationCallOrder[0]);
    expect(runCallLogsSchemaMigration).toHaveBeenCalledWith(sequelize, expect.anything());
    expect(migrateCallDownListSchema).toHaveBeenCalledWith(sequelize);
    expect(callDownSyncSpy.mock.invocationCallOrder[0])
      .toBeLessThan(migrateCallDownListSchema.mock.invocationCallOrder[0]);
  });

  test('skips schema sync and migrations when DISABLE_SYNC_DB_TABLE is set', async () => {
    process.env.DISABLE_SYNC_DB_TABLE = 'true';

    await initializeCore({ skipAnalyticsInit: true });

    expect(migrateMessageLogsSchema).not.toHaveBeenCalled();
    expect(migrateCallDownListSchema).not.toHaveBeenCalled();
    expect(runCallLogsSchemaMigration).not.toHaveBeenCalled();
  });
});

export {};
