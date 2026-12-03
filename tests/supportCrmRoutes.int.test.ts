const originalDisableSyncDbTable = process.env.DISABLE_SYNC_DB_TABLE;
process.env.DISABLE_SYNC_DB_TABLE = 'true';

const request = require('supertest');
const nock = require('nock');
const { Op } = require('sequelize');

const logger = require('@app-connect/core/lib/logger');
const { CacheModel } = require('@app-connect/core/models/cacheModel');
const supportAuth = require('../src/support/auth');
const { AccountDataModel } = require('@app-connect/core/models/accountDataModel');
const { UserModel } = require('@app-connect/core/models/userModel');
const { recordDealerConnection } = require('../src/connectors/vinsolutions/dealerUsage');
const { getServer } = require('../src/index');

async function historyData(dealerId) {
  const row = await AccountDataModel.findOne({
    where: { rcAccountId: 'support', platformName: 'vinsolutions', dataKey: `support-history:${dealerId}` },
  });
  return row?.data;
}

async function eventRows(dealerId) {
  const rows = await AccountDataModel.findAll({
    where: { rcAccountId: 'support', platformName: 'vinsolutions', dataKey: { [Op.like]: `support-event:${dealerId}:%` } },
  });
  return rows.map((row) => row.data).sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
}

const RC_SERVER = 'https://platform.ringcentral.com';
const VIN_API = 'https://api.vinsolutions.com';
const VIN_AUTH = 'https://authentication.vinsolutions.com';
const STAFF_TOKEN = 'staff-token';

const ENV = {
  VINSOLUTIONS_LEAD_MANAGEMENT_CLIENT_ID: 'lm-client',
  VINSOLUTIONS_LEAD_MANAGEMENT_CLIENT_SECRET: 'lm-secret',
  VINSOLUTIONS_LEAD_MANAGEMENT_API_KEY: 'lm-api-key',
  VINSOLUTIONS_CALL_TRACKING_CLIENT_ID: 'ct-client',
  VINSOLUTIONS_CALL_TRACKING_CLIENT_SECRET: 'ct-secret',
  VINSOLUTIONS_CALL_TRACKING_API_KEY: 'ct-api-key',
};
const originalEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));

function mockStaff() {
  return nock(RC_SERVER)
    .persist()
    .get('/restapi/v1.0/account/~/extension/~')
    .matchHeader('authorization', `Bearer ${STAFF_TOKEN}`)
    .reply(200, {
      id: 101,
      name: 'Support Agent',
      status: 'Enabled',
      contact: { email: 'agent@ringcentral.test' },
      account: { id: '37439510' },
    });
}

function mockToken(clientId, accessToken) {
  return nock(VIN_AUTH)
    .post('/connect/token', (body) => body.grant_type === 'client_credentials'
      && body.client_id === clientId
      && body.scope === 'PublicAPI')
    .reply(200, { access_token: accessToken, expires_in: 3600 });
}

function mockDealers(apiKey, accessToken, items, status = 200) {
  return nock(VIN_API)
    .get('/gateway/v1/organization/dealers')
    .matchHeader('api_key', apiKey)
    .matchHeader('authorization', `Bearer ${accessToken}`)
    .reply(status, status === 200 ? { Count: items.length, Items: items } : { Message: 'Boom' });
}

function mockRemove(apiKey, accessToken, dealerId, status = 200) {
  return nock(VIN_API)
    .post(`/gateway/v1/organization/dealers/id/${dealerId}/remove`)
    .matchHeader('api_key', apiKey)
    .matchHeader('authorization', `Bearer ${accessToken}`)
    .matchHeader('content-type', 'application/json')
    .matchHeader('accept', 'application/json')
    .reply(status, status === 200 ? {} : { Message: status === 404 ? 'Not found' : 'Upstream failure' });
}

const BOTH_SERVICES = { services: ['leadManagement', 'callTracking'] };
const dealerA = { DealerId: 12617, Name: 'Data Gateway Motors', City: 'Mission', State: 'KS' };
const dealerB = { DealerId: 6946, Name: 'Gordon Chevrolet of Orange Park', City: 'Orange Park', State: 'FL' };
const usageTestUserIds = [412, 413, 414].map(userId => `${userId}-${dealerA.DealerId}-vinsolutions`)
  .concat(`415-${dealerB.DealerId}-vinsolutions`);

function api() {
  return request(getServer());
}

function withStaff(req) {
  return req.set('X-RC-Access-Token', STAFF_TOKEN);
}

describe('Support console CRM routes', () => {
  let warnSpy;
  let errorSpy;

  beforeAll(async () => {
    await AccountDataModel.sync();
    await UserModel.destroy({ where: { id: { [Op.in]: usageTestUserIds } } });
  });

  afterAll(async () => {
    await UserModel.destroy({ where: { id: { [Op.in]: usageTestUserIds } } });
    if (originalDisableSyncDbTable === undefined) {
      delete process.env.DISABLE_SYNC_DB_TABLE;
    } else {
      process.env.DISABLE_SYNC_DB_TABLE = originalDisableSyncDbTable;
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(async () => {
    Object.assign(process.env, ENV);
    supportAuth.clearSupportSessionCache();
    await Promise.all([
      AccountDataModel.destroy({ where: { rcAccountId: 'support' } }),
      CacheModel.destroy({ where: { userId: 'support' } }),
    ]);
    mockStaff();
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    nock.cleanAll();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test('every CRM route requires a Support staff token', async () => {
    const responses = await Promise.all([
      api().get('/support/crm/vinsolutions/integrations'),
      api().get('/support/crm/vinsolutions/integrations/12617/users'),
      api().post('/support/crm/vinsolutions/integrations/12617/remove'),
      api().get('/support/crm/vinsolutions/history'),
      api().get('/support/crm/vinsolutions/allowlist'),
      api().put('/support/crm/vinsolutions/allowlist/12617'),
      api().delete('/support/crm/vinsolutions/allowlist/12617'),
    ]);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401, 401, 401, 401]);
  });

  test('rejects an unsupported CRM platform', async () => {
    const response = await withStaff(api().get('/support/crm/bullhorn/integrations'));
    expect(response.status).toBe(404);
    expect(response.body.error).toContain('Unsupported CRM platform');
  });

  test('merges dealers from both services, flags the allowlist, and records history', async () => {
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockDealers('lm-api-key', 'lm-token', [dealerA, dealerB]);
    mockDealers('ct-api-key', 'ct-token', [dealerA]);
    await withStaff(api().put('/support/crm/vinsolutions/allowlist/6946')).send({ note: 'Paid customer' });

    const response = await withStaff(api().get('/support/crm/vinsolutions/integrations'));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      platform: 'vinsolutions',
      services: ['leadManagement', 'callTracking'],
      serviceErrors: {},
      integrations: [
        {
          id: '6946',
          name: 'Gordon Chevrolet of Orange Park',
          details: { city: 'Orange Park', state: 'FL' },
          services: { leadManagement: 'active', callTracking: 'inactive' },
          allowlisted: true,
          usage: { rcAccountIds: [], connectedUserCount: 0, lastConnectedAt: null },
        },
        {
          id: '12617',
          name: 'Data Gateway Motors',
          details: { city: 'Mission', state: 'KS' },
          services: { leadManagement: 'active', callTracking: 'active' },
          allowlisted: false,
          usage: { rcAccountIds: [], connectedUserCount: 0, lastConnectedAt: null },
        },
      ],
    });

    const record = await historyData(6946);
    expect(Object.keys(record.services)).toEqual(['leadManagement']);
    expect(record.services.leadManagement.firstSeenAt).toEqual(record.services.leadManagement.lastSeenAt);
    expect(record.firstSeenAt).toEqual(record.services.leadManagement.firstSeenAt);
  });

  test('reports dealer account IDs, connected users, and the latest successful login after logout', async () => {
    const dealerId = dealerA.DealerId;
    const crmUserId = 412;
    const currentUserId = `${crmUserId}-${dealerId}-vinsolutions`;
    const accountId = '91000000000000001';
    const otherAccountId = '91000000000000002';
    await UserModel.bulkCreate([
      { id: `413-${dealerId}-vinsolutions`, platform: 'vinsolutions', rcAccountId: accountId,
        accessToken: 'vinsolutions-connected', platformAdditionalInfo: { dealerId: String(dealerId) } },
      { id: `414-${dealerId}-vinsolutions`, platform: 'vinsolutions', rcAccountId: otherAccountId,
        accessToken: '', platformAdditionalInfo: { dealerId } },
      { id: '415-6946-vinsolutions', platform: 'vinsolutions', rcAccountId: '91000000000000003',
        accessToken: 'vinsolutions-connected', platformAdditionalInfo: { dealerId: dealerB.DealerId } },
    ]);
    const beforeLogin = new Date();
    await recordDealerConnection(String(dealerId), new Date('2025-01-01T00:00:00.000Z'));
    nock(RC_SERVER)
      .get('/restapi/v1.0/account/~/extension/~')
      .matchHeader('authorization', 'Bearer dealer-token')
      .reply(200, { id: '412', account: { id: accountId } });
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockDealers('lm-api-key', 'lm-token', [dealerA]);
    nock(VIN_API)
      .get(`/gateway/v1/tenant/user/id/${crmUserId}`)
      .query({ dealerId: String(dealerId) })
      .reply(200, { UserId: crmUserId, FullName: 'Dealer user' });

    const login = await api().post('/apiKeyLogin').set('X-RC-Access-Token', 'dealer-token').send({
      platform: 'vinsolutions',
      additionalInfo: { dealerId, crmUserId },
    });
    expect(login.status).toBe(200);
    expect((await UserModel.findByPk(currentUserId)).rcAccountId).toBe(accountId);
    await recordDealerConnection(String(dealerId), new Date('2025-06-01T00:00:00.000Z'));

    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockDealers('lm-api-key', 'lm-token', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', [dealerA]);
    const listing = await withStaff(api().get('/support/crm/vinsolutions/integrations'));
    expect(listing.status).toBe(200);
    const usage = listing.body.integrations[0].usage;
    expect(usage).toEqual({
      rcAccountIds: [accountId, otherAccountId],
      connectedUserCount: 2,
      lastConnectedAt: expect.any(String),
    });
    expect(new Date(usage.lastConnectedAt).getTime()).toBeGreaterThanOrEqual(beforeLogin.getTime());

    const logout = await api().post('/unAuthorize').query({ jwtToken: login.body.jwtToken }).send({});
    expect(logout.status).toBe(200);
    mockDealers('lm-api-key', 'lm-token', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', [dealerA]);
    const afterLogout = await withStaff(api().get('/support/crm/vinsolutions/integrations'));
    expect(afterLogout.body.integrations[0].usage).toEqual({ ...usage, connectedUserCount: 1 });
    expect(nock.isDone()).toBe(true);
  });

  test('reuses the cached service token and mints a new one when VinSolutions rejects it', async () => {
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockDealers('lm-api-key', 'lm-token', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', []);
    await withStaff(api().get('/support/crm/vinsolutions/integrations'));

    // Cached tokens are reused; the Lead Management one is then rejected and replaced once.
    mockDealers('lm-api-key', 'lm-token', [], 401);
    mockToken('lm-client', 'lm-token-2');
    mockDealers('lm-api-key', 'lm-token-2', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', [dealerA]);
    const response = await withStaff(api().get('/support/crm/vinsolutions/integrations'));

    expect(response.status).toBe(200);
    expect(response.body.integrations[0].services).toEqual({ leadManagement: 'active', callTracking: 'active' });
    expect(nock.isDone()).toBe(true);
    const cached = await CacheModel.findByPk('support-vinsolutions-leadManagement-token');
    expect(cached.data.accessToken).toMatch(/^ac-token:v1:/);
    mockDealers('lm-api-key', 'lm-token-2', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', [dealerA]);
    const nextListing = await withStaff(api().get('/support/crm/vinsolutions/integrations'));
    expect(nextListing.status).toBe(200);
    expect(nock.isDone()).toBe(true);
  });

  test('keeps first-seen times and updates last-seen times on later listings', async () => {
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockDealers('lm-api-key', 'lm-token', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', []);
    await withStaff(api().get('/support/crm/vinsolutions/integrations'));
    const first = (await historyData(12617)).services;

    await new Promise((resolve) => setTimeout(resolve, 5));
    mockDealers('lm-api-key', 'lm-token', [{ ...dealerA, Name: 'Renamed Motors' }]);
    mockDealers('ct-api-key', 'ct-token', [dealerA]);
    await withStaff(api().get('/support/crm/vinsolutions/integrations'));
    const record = await historyData(12617);

    expect(record.name).toBe('Renamed Motors');
    expect(record.services.leadManagement.firstSeenAt).toBe(first.leadManagement.firstSeenAt);
    expect(record.services.leadManagement.lastSeenAt > first.leadManagement.lastSeenAt).toBe(true);
    expect(record.services.callTracking.firstSeenAt).toBeTruthy();
  });

  test('reports a service that cannot be listed without hiding the other one', async () => {
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockDealers('lm-api-key', 'lm-token', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', [], 503);

    const response = await withStaff(api().get('/support/crm/vinsolutions/integrations'));

    expect(response.status).toBe(200);
    expect(response.body.serviceErrors).toEqual({ callTracking: 'VinSolutions returned 503: Boom' });
    expect(response.body.integrations[0].services).toEqual({ leadManagement: 'active', callTracking: 'unknown' });
  });

  test('reports missing credentials per service without calling VinSolutions', async () => {
    delete process.env.VINSOLUTIONS_CALL_TRACKING_API_KEY;
    mockToken('lm-client', 'lm-token');
    mockDealers('lm-api-key', 'lm-token', []);

    const response = await withStaff(api().get('/support/crm/vinsolutions/integrations'));

    expect(response.body.serviceErrors).toEqual({
      callTracking: 'VinSolutions callTracking credentials are not configured',
    });
    expect(JSON.stringify(response.body)).not.toContain('secret');
  });

  describe('dealer users', () => {
    const userAnn = { UserId: 7, FullName: 'Ann Lee', FirstName: 'Ann', LastName: 'Lee', EmailAddress: 'ann@dealer.test', UserGroup: 'Manager', UserTypes: ['Manager'], IlmAccess: 'Admin' };
    const userBob = { UserId: 9, FullName: 'Bob Ray', EmailAddress: 'bob@dealer.test', UserGroup: 'Office', UserTypes: [], IlmAccess: 'SalesPerson' };

    function mockUsers(apiKey, accessToken, dealerId, reply, status = 200) {
      return nock(VIN_API)
        .get('/gateway/v1/tenant/user')
        .query({ dealerid: String(dealerId) })
        .matchHeader('api_key', apiKey)
        .matchHeader('authorization', `Bearer ${accessToken}`)
        .reply(status, reply);
    }

    test('merges users by ID across services and sorts them by name', async () => {
      mockToken('lm-client', 'lm-token');
      mockToken('ct-client', 'ct-token');
      mockUsers('lm-api-key', 'lm-token', 12617, [userBob, userAnn]);
      mockUsers('ct-api-key', 'ct-token', 12617, [userAnn]);

      const response = await withStaff(api().get('/support/crm/vinsolutions/integrations/12617/users'));

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        platform: 'vinsolutions',
        integrationId: '12617',
        services: ['leadManagement', 'callTracking'],
        serviceErrors: {},
        users: [
          { id: '7', name: 'Ann Lee', email: 'ann@dealer.test', group: 'Manager', roles: ['Manager'], access: 'Admin', services: ['leadManagement', 'callTracking'] },
          { id: '9', name: 'Bob Ray', email: 'bob@dealer.test', group: 'Office', roles: [], access: 'SalesPerson', services: ['leadManagement'] },
        ],
      });
    });

    test('skips a service the dealer has not enabled but reports other failures', async () => {
      mockToken('lm-client', 'lm-token');
      mockToken('ct-client', 'ct-token');
      mockUsers('lm-api-key', 'lm-token', 12617, { Message: 'Supplied dealer id is not associated with your authorization token.' }, 403);
      mockUsers('ct-api-key', 'ct-token', 12617, { Message: 'Boom' }, 503);

      const response = await withStaff(api().get('/support/crm/vinsolutions/integrations/12617/users'));

      expect(response.status).toBe(200);
      expect(response.body.users).toEqual([]);
      expect(response.body.serviceErrors).toEqual({ callTracking: 'VinSolutions returned 503: Boom' });
    });

    test('rejects an invalid dealer ID and an unsupported platform', async () => {
      const invalid = await withStaff(api().get('/support/crm/vinsolutions/integrations/abc/users'));
      const unsupported = await withStaff(api().get('/support/crm/bullhorn/integrations/12617/users'));
      expect(invalid.status).toBe(400);
      expect(unsupported.status).toBe(404);
    });
  });

  test('removes a dealer from both services and records who did it', async () => {
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockRemove('lm-api-key', 'lm-token', 12617);
    mockRemove('ct-api-key', 'ct-token', 12617, 404);

    const response = await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove')).send(BOTH_SERVICES);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      platform: 'vinsolutions',
      integrationId: '12617',
      results: {
        leadManagement: { status: 'removed' },
        callTracking: { status: 'alreadyRemoved', message: 'VinSolutions returned 404: Not found' },
      },
    });
    const events = await eventRows(12617);
    expect(events.map((event) => [event.service, event.result, event.actorName, event.actorExtensionId])).toEqual([
      ['leadManagement', 'removed', 'Support Agent', '101'],
      ['callTracking', 'alreadyRemoved', 'Support Agent', '101'],
    ]);
  });

  test('removes a dealer from only the selected service', async () => {
    mockToken('ct-client', 'ct-token');
    mockRemove('ct-api-key', 'ct-token', 12617);

    const response = await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove'))
      .send({ services: ['callTracking', 'callTracking'] });

    expect(response.status).toBe(200);
    expect(response.body.results).toEqual({ callTracking: { status: 'removed' } });
    expect(nock.isDone()).toBe(true);
    const events = await eventRows(12617);
    expect(events.map((event) => event.service)).toEqual(['callTracking']);
  });

  test.each([
    ['missing', undefined],
    ['empty', []],
    ['unknown', ['leadManagement', 'appointments']],
    ['not a list', 'callTracking'],
  ])('rejects %s services without calling VinSolutions', async (_label, services) => {
    const response = await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove'))
      .send(services === undefined ? {} : { services });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain('leadManagement, callTracking');
    expect(await historyData(12617)).toBeUndefined();
  });

  test('returns per-service failures from remove', async () => {
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockRemove('lm-api-key', 'lm-token', 12617, 500);
    mockRemove('ct-api-key', 'ct-token', 12617);

    const response = await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove')).send(BOTH_SERVICES);

    expect(response.body.results).toEqual({
      leadManagement: { status: 'failed', message: 'VinSolutions returned 500: Upstream failure' },
      callTracking: { status: 'removed' },
    });
    const failed = (await eventRows(12617)).find((event) => event.service === 'leadManagement');
    expect(failed.errorMessage).toBe('VinSolutions returned 500: Upstream failure');
  });

  test('requires explicit confirmation to remove an allowlisted dealer', async () => {
    await withStaff(api().put('/support/crm/vinsolutions/allowlist/12617'));

    const refused = await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove')).send(BOTH_SERVICES);
    expect(refused.status).toBe(409);
    expect(await historyData(12617)).toBeUndefined();

    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockRemove('lm-api-key', 'lm-token', 12617);
    mockRemove('ct-api-key', 'ct-token', 12617);
    const confirmed = await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove'))
      .send({ ...BOTH_SERVICES, confirmAllowlisted: true });
    expect(confirmed.status).toBe(200);
  });

  test.each(['abc', '0', '12.5', '-1'])('rejects the invalid dealer ID %s', async (id) => {
    const response = await withStaff(api().post(`/support/crm/vinsolutions/integrations/${id}/remove`));
    expect(response.status).toBe(400);
  });

  test('manages allowlist entries', async () => {
    const created = await withStaff(api().put('/support/crm/vinsolutions/allowlist/12617')).send({ note: 'Pilot' });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      integrationId: '12617',
      note: 'Pilot',
      addedByExtensionId: '101',
      addedByName: 'Support Agent',
    });

    const updated = await withStaff(api().put('/support/crm/vinsolutions/allowlist/12617')).send({ note: 'Paid' });
    expect(updated.body).toMatchObject({ note: 'Paid', addedByName: 'Support Agent' });
    const kept = await withStaff(api().put('/support/crm/vinsolutions/allowlist/12617')).send({});
    expect(kept.body.note).toBe('Paid');

    const listed = await withStaff(api().get('/support/crm/vinsolutions/allowlist'));
    expect(listed.body.entries.map((entry) => entry.integrationId)).toEqual(['12617']);

    expect((await withStaff(api().delete('/support/crm/vinsolutions/allowlist/12617'))).status).toBe(204);
    expect((await withStaff(api().delete('/support/crm/vinsolutions/allowlist/12617'))).status).toBe(404);
  });

  test('rejects a non-string allowlist note', async () => {
    const response = await withStaff(api().put('/support/crm/vinsolutions/allowlist/12617')).send({ note: 42 });
    expect(response.status).toBe(400);
  });

  test('returns history with removal events, including removals of dealers never listed', async () => {
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockDealers('lm-api-key', 'lm-token', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', []);
    await withStaff(api().get('/support/crm/vinsolutions/integrations'));
    mockRemove('lm-api-key', 'lm-token', 12617);
    mockRemove('ct-api-key', 'ct-token', 12617, 404);
    await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove')).send(BOTH_SERVICES);
    mockRemove('lm-api-key', 'lm-token', 999, 404);
    mockRemove('ct-api-key', 'ct-token', 999, 404);
    await withStaff(api().post('/support/crm/vinsolutions/integrations/999/remove')).send(BOTH_SERVICES);
    await withStaff(api().put('/support/crm/vinsolutions/allowlist/999'));

    const response = await withStaff(api().get('/support/crm/vinsolutions/history'));

    expect(response.status).toBe(200);
    const [listed, unlisted] = response.body.history;
    expect(listed).toMatchObject({ id: '12617', name: 'Data Gateway Motors', allowlisted: false });
    expect(listed.firstSeenAt).toBeTruthy();
    expect(listed.services.leadManagement.firstSeenAt).toBeTruthy();
    expect(listed.events).toHaveLength(2);
    expect(listed.events[0]).toMatchObject({ action: 'remove', actorName: 'Support Agent', actorEmail: 'agent@ringcentral.test' });
    expect(unlisted).toMatchObject({ id: '999', name: '', firstSeenAt: null, allowlisted: true });
    expect(unlisted.events.map((event) => event.result)).toEqual(['alreadyRemoved', 'alreadyRemoved']);
  });

  test('keeps staff extension IDs out of history responses', async () => {
    mockToken('lm-client', 'lm-token');
    mockRemove('lm-api-key', 'lm-token', 12617);
    await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove'))
      .send({ services: ['leadManagement'] });

    const response = await withStaff(api().get('/support/crm/vinsolutions/history'));
    expect(response.body.history[0].events).toHaveLength(1);
    expect(JSON.stringify(response.body)).not.toContain('actorExtensionId');
  });

  test('a listing never overwrites removal events, even when it overlaps a removal', async () => {
    mockToken('lm-client', 'lm-token');
    mockToken('ct-client', 'ct-token');
    mockDealers('lm-api-key', 'lm-token', [dealerA]);
    mockDealers('ct-api-key', 'ct-token', []);
    mockRemove('lm-api-key', 'lm-token', 12617);
    mockRemove('ct-api-key', 'ct-token', 12617);

    await Promise.all([
      withStaff(api().get('/support/crm/vinsolutions/integrations')),
      withStaff(api().get('/support/crm/vinsolutions/integrations')),
      withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove')).send(BOTH_SERVICES),
    ]);

    expect(await eventRows(12617)).toHaveLength(2);
    expect((await historyData(12617)).name).toBe('Data Gateway Motors');
  });

  test('records the removal attempt before calling the CRM, and does not call it when that fails', async () => {
    const spy = jest.spyOn(AccountDataModel, 'create').mockRejectedValueOnce(new Error('db down'));
    const response = await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove')).send(BOTH_SERVICES);
    expect(response.status).toBe(500);
    spy.mockRestore();
    // The second attempt row was written before the first failed; it must not look like a removal.
    expect((await eventRows(12617)).map((event) => [event.result, event.errorMessage]))
      .toEqual([['failed', 'Removal was not attempted']]);

    mockToken('lm-client', 'lm-token');
    mockRemove('lm-api-key', 'lm-token', 12617);
    const seen: string[] = [];
    const original = AccountDataModel.create.bind(AccountDataModel);
    const createSpy = jest.spyOn(AccountDataModel, 'create').mockImplementation(async (values: any) => {
      seen.push(values.data.result);
      return original(values);
    });
    await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove')).send({ services: ['leadManagement'] });
    createSpy.mockRestore();
    expect(seen).toEqual(['attempted']);
    expect((await eventRows(12617))[0].result).toBe('removed');
  });

  test('still reports the removal when saving its result fails', async () => {
    mockToken('lm-client', 'lm-token');
    mockRemove('lm-api-key', 'lm-token', 12617);
    const original = AccountDataModel.create.bind(AccountDataModel);
    const createSpy = jest.spyOn(AccountDataModel, 'create').mockImplementation(async (values: any) => {
      const row = await original(values);
      row.update = jest.fn().mockRejectedValue(new Error('db down'));
      return row;
    });

    const response = await withStaff(api().post('/support/crm/vinsolutions/integrations/12617/remove'))
      .send({ services: ['leadManagement'] });
    createSpy.mockRestore();

    expect(response.status).toBe(200);
    expect(response.body.results.leadManagement).toEqual({ status: 'removed' });
    expect(errorSpy).toHaveBeenCalled();
    const history = await withStaff(api().get('/support/crm/vinsolutions/history'));
    expect(history.body.history[0].events[0]).toMatchObject({ result: 'failed', errorMessage: 'Outcome was not recorded' });
  });

  test('records allowlist changes with who made them', async () => {
    await withStaff(api().put('/support/crm/vinsolutions/allowlist/12617')).send({ note: 'Pilot' });
    await withStaff(api().put('/support/crm/vinsolutions/allowlist/12617')).send({ note: 'Paid' });
    await withStaff(api().delete('/support/crm/vinsolutions/allowlist/12617'));

    const response = await withStaff(api().get('/support/crm/vinsolutions/history'));
    const entry = response.body.history.find((item) => item.id === '12617');
    expect(entry.events).toEqual([]);
    expect(entry.allowlistEvents.map((event) => event.action).sort())
      .toEqual(['allowlist-add', 'allowlist-remove', 'allowlist-update']);
    expect(entry.allowlistEvents.every((event) => event.actorName === 'Support Agent')).toBe(true);
    expect(JSON.stringify(response.body)).not.toContain('actorExtensionId');
  });

  test('hides internal failures', async () => {
    const spy = jest.spyOn(AccountDataModel, 'findAll').mockRejectedValue(new Error('db down'));
    const response = await withStaff(api().get('/support/crm/vinsolutions/allowlist'));
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

export {};
