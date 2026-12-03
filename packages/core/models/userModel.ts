import { tokenFieldAccessors, USER_TOKEN_STORAGE_LENGTH } from './tokenStorageFields';

const Sequelize = require('sequelize');
const { sequelize: rawSequelize } = require('./sequelize');
const sequelize = rawSequelize as any;

// Model for User data
const UserModel = sequelize.define('users', {
  // id = {crmName}-{crmUserId}
  id: {
    type: Sequelize.STRING,
    primaryKey: true,
  },
  rcAccountId: {
    type: Sequelize.STRING,
  },
  hostname: {
    type: Sequelize.STRING,
  },
  timezoneName: {
    type: Sequelize.STRING,
  },
  timezoneOffset: {
    type: Sequelize.STRING,
  },
  platform: {
    type: Sequelize.STRING,
  },
  // in apiKey auth, accessToken will be API key
  accessToken: {
    type: Sequelize.STRING(USER_TOKEN_STORAGE_LENGTH),
    ...tokenFieldAccessors('users', 'accessToken'),
  },
  refreshToken: {
    type: Sequelize.STRING(USER_TOKEN_STORAGE_LENGTH),
    ...tokenFieldAccessors('users', 'refreshToken'),
  },
  tokenExpiry: {
    type: Sequelize.DATE
  },
  platformAdditionalInfo: {
    type: Sequelize.JSON,
    ...tokenFieldAccessors('users', 'platformAdditionalInfo'),
  },
  hashedRcExtensionId: {
    type: Sequelize.STRING,
  },
  userSettings: {
    type: Sequelize.JSON
  }
});

export { UserModel };
