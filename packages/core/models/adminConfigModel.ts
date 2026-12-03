import { tokenFieldAccessors } from './tokenStorageFields';

const Sequelize = require('sequelize');
const { sequelize: rawSequelize } = require('./sequelize');
const sequelize = rawSequelize as any;

// Model for Admin data
const AdminConfigModel = sequelize.define('adminConfigs', {
  // hashed rc account ID
  id: {
    type: Sequelize.STRING,
    primaryKey: true,
  },
  userSettings: {
    type: Sequelize.JSON
  },
  // Obsolete
  customAdapter: {
    type: Sequelize.JSON
  },
  adminAccessToken: {
    type: Sequelize.TEXT,
    ...tokenFieldAccessors('adminConfigs', 'adminAccessToken'),
  },
  adminRefreshToken: {
    type: Sequelize.TEXT,
    ...tokenFieldAccessors('adminConfigs', 'adminRefreshToken'),
  },
  adminTokenExpiry: {
    type: Sequelize.DATE
  },
    // Array of:
  // {
  //   crmUserId: string,
  //   rcExtensionId: array of strings,
  //   rcxAgentIds?: { [rcExtensionId]: array of RingCX agent ID strings }
  // }
  userMappings: {
    type: Sequelize.JSON
  }
});

export { AdminConfigModel };
