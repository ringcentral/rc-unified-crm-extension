import { isEncryptedCredential } from '../../lib/tokenEncryption';
import { AdminConfigModel } from '../../models/adminConfigModel';
import { sequelize } from '../../models/sequelize';
import { UserModel } from '../../models/userModel';

jest.mock('../../models/sequelize', () => {
  const { Sequelize } = require('sequelize');
  return {
    sequelize: new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
  };
});

describe('OAuth token storage models', () => {
  test('stores current credentials encrypted and preserves disconnect semantics', async () => {
    const id = 'pipedrive-crm-user';
    const accessToken = 'a'.repeat(2500);
    const refreshToken = 'r'.repeat(2500);
    const attributes = UserModel.getAttributes();
    expect(attributes.accessToken.type.toSql()).toBe('VARCHAR(3500)');
    expect(attributes.refreshToken.type.toSql()).toBe('VARCHAR(3500)');
    const user = await UserModel.create({ id, platform: 'pipedrive', accessToken, refreshToken });

    let stored = await UserModel.findByPk(id, { raw: true });
    expect(isEncryptedCredential(stored.accessToken)).toBe(true);
    expect(isEncryptedCredential(stored.refreshToken)).toBe(true);
    expect(Buffer.byteLength(stored.accessToken)).toBe(3403);
    expect(Buffer.byteLength(stored.refreshToken)).toBe(3403);
    expect(user.accessToken).toBe(accessToken);
    expect(user.refreshToken).toBe(refreshToken);

    user.accessToken = 'refreshed-access-token';
    user.refreshToken = 'refreshed-refresh-token';
    await user.save();

    const reloaded = await UserModel.findByPk(id);
    expect(reloaded.accessToken).toBe('refreshed-access-token');
    expect(reloaded.refreshToken).toBe('refreshed-refresh-token');
    const rotated = await UserModel.findByPk(id, { raw: true });
    expect(isEncryptedCredential(rotated.accessToken)).toBe(true);
    expect(isEncryptedCredential(rotated.refreshToken)).toBe(true);
    expect(rotated.refreshToken).not.toBe(stored.refreshToken);

    reloaded.accessToken = '';
    reloaded.refreshToken = '';
    await reloaded.save();

    stored = await UserModel.findByPk(id, { raw: true });
    expect(stored.accessToken).toBe('');
    expect(stored.refreshToken).toBe('');
  });

  test('encrypts provider-specific tokens and preserves metadata and the VinSolutions marker', async () => {
    const vinInfo = {
      dealerId: 'dealer-1',
      vinsLeadManagementAccessToken: 'lead-management-token',
      vinsCallTrackingAccessToken: 'call-tracking-token'
    };
    await UserModel.create({
      id: 'vinsolutions-user',
      platform: 'vinsolutions',
      accessToken: 'vinsolutions-connected',
      platformAdditionalInfo: vinInfo
    });
    const storedVin = await UserModel.findByPk('vinsolutions-user', { raw: true });
    expect(storedVin.accessToken).toBe('vinsolutions-connected');
    const storedVinInfo = JSON.parse(storedVin.platformAdditionalInfo);
    expect(storedVinInfo.dealerId).toBe(vinInfo.dealerId);
    expect(isEncryptedCredential(storedVinInfo.vinsLeadManagementAccessToken)).toBe(true);
    expect(isEncryptedCredential(storedVinInfo.vinsCallTrackingAccessToken)).toBe(true);
    const vin = await UserModel.findByPk('vinsolutions-user');
    expect(vin.platformAdditionalInfo).toEqual(vinInfo);

    const bullhornInfo = { restUrl: 'https://example.test/bullhorn/', bhRestToken: 'bullhorn-token' };
    await UserModel.create({ id: 'bullhorn-user', platform: 'bullhorn', platformAdditionalInfo: bullhornInfo });
    const storedBullhorn = await UserModel.findByPk('bullhorn-user', { raw: true });
    const storedBullhornInfo = JSON.parse(storedBullhorn.platformAdditionalInfo);
    expect(storedBullhornInfo.restUrl).toBe(bullhornInfo.restUrl);
    expect(isEncryptedCredential(storedBullhornInfo.bhRestToken)).toBe(true);
    const bullhorn = await UserModel.findByPk('bullhorn-user');
    expect(bullhorn.platformAdditionalInfo).toEqual(bullhornInfo);

    bullhorn.platformAdditionalInfo = { ...bullhorn.platformAdditionalInfo, bhRestToken: null };
    await bullhorn.save({ fields: ['platformAdditionalInfo'] });
    const cleared = await UserModel.findByPk('bullhorn-user', { raw: true });
    expect(JSON.parse(cleared.platformAdditionalInfo)).toEqual({ ...bullhornInfo, bhRestToken: null });
  });

  test('encrypts the same string as a credential when the user is on another platform', async () => {
    const id = 'insightly-user';
    const accessToken = 'vinsolutions-connected';
    await UserModel.create({ id, platform: 'insightly', accessToken });

    const stored = await UserModel.findByPk(id, { raw: true });
    expect(isEncryptedCredential(stored.accessToken)).toBe(true);
    const user = await UserModel.findByPk(id);
    expect(user.accessToken).toBe(accessToken);
  });

  test('encrypts long administrator credentials when the provider refresh uses bulk update', async () => {
    const id = 'ringcentral-admin';
    const adminRefreshToken = 'r'.repeat(480);
    await AdminConfigModel.create({ id });
    await AdminConfigModel.update({ adminAccessToken: 'admin-access-token', adminRefreshToken }, { where: { id } });

    const stored = await AdminConfigModel.findByPk(id, { raw: true });
    expect(isEncryptedCredential(stored.adminAccessToken)).toBe(true);
    expect(isEncryptedCredential(stored.adminRefreshToken)).toBe(true);
    expect(stored.adminRefreshToken.length).toBeGreaterThan(512);

    const admin = await AdminConfigModel.findByPk(id);
    expect(admin.adminAccessToken).toBe('admin-access-token');
    expect(admin.adminRefreshToken).toBe(adminRefreshToken);
  });

  test('reads historical plaintext rows during the transition', async () => {
    const now = new Date();
    const queryInterface = sequelize.getQueryInterface();
    await queryInterface.bulkInsert(UserModel.getTableName(), [{
      id: 'legacy-user',
      platform: 'pipedrive',
      accessToken: 'legacy-access-token',
      refreshToken: 'legacy-refresh-token',
      createdAt: now,
      updatedAt: now
    }]);
    await queryInterface.bulkInsert(AdminConfigModel.getTableName(), [{
      id: 'legacy-admin',
      adminAccessToken: 'legacy-admin-access-token',
      adminRefreshToken: 'legacy-admin-refresh-token',
      createdAt: now,
      updatedAt: now
    }]);

    const user = await UserModel.findByPk('legacy-user');
    expect(user.accessToken).toBe('legacy-access-token');
    expect(user.refreshToken).toBe('legacy-refresh-token');
    const admin = await AdminConfigModel.findByPk('legacy-admin');
    expect(admin.adminAccessToken).toBe('legacy-admin-access-token');
    expect(admin.adminRefreshToken).toBe('legacy-admin-refresh-token');
  });
});
