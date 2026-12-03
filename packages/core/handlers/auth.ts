// @ts-check
import type { Transaction } from 'sequelize';
import type { SaveUserInfoParams, ValidateApiKeyUserSave } from '../types';

/** @typedef {import('../types').ApiKeyLoginParams} ApiKeyLoginParams */
/** @typedef {import('../types').AuthHandlerResult} AuthHandlerResult */
/** @typedef {import('../types').AuthValidationParams} AuthValidationParams */
/** @typedef {import('../types').AuthValidationResult} AuthValidationResult */
/** @typedef {import('../types').LicenseStatusParams} LicenseStatusParams */
/** @typedef {import('../types').OAuthCallbackParams} OAuthCallbackParams */
/** @typedef {import('../types').RingcentralOAuthCallbackParams} RingcentralOAuthCallbackParams */

const oauth = /** @type {any} */ (require('../lib/oauth'));
const { UserModel: UserModelImport } = require('../models/userModel');
const UserModel = /** @type {any} */ (UserModelImport);
const connectorRegistry = /** @type {any} */ (require('../connector/registry'));
const Op = /** @type {any} */ (require('sequelize').Op);
const { RingCentral: RingCentralImport } = require('../lib/ringcentral');
const RingCentral = /** @type {any} */ (RingCentralImport);
const adminCore = /** @type {any} */ (require('./admin'));
const { Connector: ConnectorImport } = require('../models/dynamo/connectorSchema');
const Connector = /** @type {any} */ (ConnectorImport);
const { handleDatabaseError } = require('../lib/errorHandler');
const managedAuthCore = /** @type {any} */ (require('./managedAuth'));
const managedOAuthCore = /** @type {any} */ (require('./managedOAuth'));
const { getHashValue } = require('../lib/util');
const logger = require('../lib/logger');

/**
 * @param {OAuthCallbackParams} params
 * @returns {Promise<AuthHandlerResult>}
 */
async function onOAuthCallback({ platform, hostname, tokenUrl, query, verifiedRcAccountId, hashedRcExtensionId, isFromMCP = false }) {
    const callbackUri = query.callbackUri;
    const apiUrl = query.apiUrl;
    const username = query.username;
    const proxyId = query.proxyId;
    const userEmail = query.userEmail;
    const platformModule = connectorRegistry.getConnector(platform);
    let proxyConfig = null;
    if (proxyId) {
        proxyConfig = await Connector.getProxyConfig(proxyId);
    }
    let managedOAuthSource = null;
    let managedOAuthValues = null;
    // The MCP widget starts the CRM flow with the connector's own OAuth client.
    if (verifiedRcAccountId && !isFromMCP) {
        const managedOAuthResult = await managedOAuthCore.resolveManagedOAuthInfo({
            rcAccountId: verifiedRcAccountId,
            platform
        });
        managedOAuthSource = managedOAuthResult.source;
        managedOAuthValues = managedOAuthResult.oauthInfo;
    }
    // Connector-level OAuth info (e.g. proxy config) is always loaded so that non-credential
    // settings such as tokenEndpointAuthMethod stay in effect. Admin managed OAuth values
    // (credentials, endpoints, hostname) are layered on top and take precedence.
    let connectorOauthInfo = null;
    if (managedOAuthValues) {
        try {
            connectorOauthInfo = await platformModule.getOauthInfo({
                tokenUrl,
                hostname: managedOAuthValues.hostname ?? hostname,
                rcAccountId: verifiedRcAccountId,
                proxyId,
                proxyConfig,
                userEmail,
                isFromMCP
            });
        }
        catch (error) {
            logger.warn('Failed to load connector OAuth info while managed OAuth is configured, using managed values only', { platform, stack: error.stack });
        }
        if (connectorOauthInfo?.failMessage) {
            // Managed OAuth supplies the required values; a connector-level failure must not block it
            connectorOauthInfo = { ...connectorOauthInfo };
            delete connectorOauthInfo.failMessage;
        }
    }
    else {
        connectorOauthInfo = await platformModule.getOauthInfo({ tokenUrl, hostname, rcAccountId: verifiedRcAccountId, proxyId, proxyConfig, userEmail, isFromMCP });
    }
    const oauthInfo = managedOAuthValues
        ? { ...(connectorOauthInfo ?? {}), ...managedOAuthValues }
        : connectorOauthInfo;
    const resolvedHostname = oauthInfo?.hostname ?? hostname;
    const resolvedTokenUrl = oauthInfo?.accessTokenUri ?? tokenUrl;
    if (oauthInfo.failMessage) {
        return {
            userInfo: null,
            returnMessage: {
                messageType: 'danger',
                message: oauthInfo.failMessage
            }
        }
    }

    // Some platforms require different oauth queries, this won't affect normal OAuth process unless CRM module implements getOverridingOAuthOption() method
    let overridingOAuthOption = null;
    if (platformModule.getOverridingOAuthOption != null) {
        const callbackParams = new URL(callbackUri).searchParams;
        const code = callbackParams.get('code');
        const state = callbackParams.get('state');
        overridingOAuthOption = platformModule.getOverridingOAuthOption({
            code,
            oauthInfo,
            ...(state ? { state } : {})
        });
    }
    let oauthApp = oauth.getOAuthApp(oauthInfo);
    // Bullhorn's token endpoint can answer the code exchange POST with a 307/308 redirect, which the default
    // client-oauth2 transport cannot follow ("Body is destroyed"), so use a redirect-following request for it.
    if (platform === 'bullhorn') {
        oauthApp = oauth.useRedirectFollowingRequest(oauthApp);
    }
    const { accessToken, refreshToken, expires, data } = await oauthApp.code.getToken(callbackUri, overridingOAuthOption);
    const authHeader = `Bearer ${accessToken}`;
    const { successful, platformUserInfo, returnMessage } = await platformModule.getUserInfo({ authHeader, tokenUrl: resolvedTokenUrl, apiUrl, hostname: resolvedHostname, platform, username, callbackUri, query, proxyId, proxyConfig, userEmail, data });

    if (successful) {
        if (!accessToken) {
            return {
                userInfo: null,
                returnMessage: {
                    messageType: 'danger',
                    message: 'OAuth access token is empty'
                }
            }
        }
        let userInfo = null;
        try {
            const saveResult = await saveUserInfo({
                platformUserInfo,
                platform,
                tokenUrl: resolvedTokenUrl,
                apiUrl,
                username,
                hostname: platformUserInfo?.overridingHostname ? platformUserInfo.overridingHostname : resolvedHostname,
                accessToken,
                refreshToken,
                tokenExpiry: isNaN(expires) ? null : expires,
                rcAccountId: verifiedRcAccountId,
                hashedRcExtensionId,
                proxyId
            }, verifiedRcAccountId ? ({ existingUser }) => {
                // A verified RingCentral user who completed the CRM OAuth proves control of both
                // identities, so the connection moves to their account instead of being refused.
                // Without this, a legitimate account change (new RC account, trial -> paid, merged
                // accounts) locks the user out, because the CRM user row survives a reinstall.
                if (existingUser?.rcAccountId && existingUser.rcAccountId !== verifiedRcAccountId) {
                    logger.warn('CRM connection moved to another RingCentral account', {
                        platform,
                        crmUserId: platformUserInfo.id,
                        previousHashedRcAccountId: getHashValue(existingUser.rcAccountId, process.env.HASH_KEY),
                        newHashedRcAccountId: getHashValue(verifiedRcAccountId, process.env.HASH_KEY)
                    });
                }
                return undefined;
            } : undefined);
            if (!saveResult.userInfo) return saveResult;
            userInfo = saveResult.userInfo;
        }
        catch (error) {
            return {
                userInfo: null,
                ...handleDatabaseError(error, 'Error saving user info')
            };
        }
        if (platformModule.postSaveUserInfo) {
            userInfo = await platformModule.postSaveUserInfo({ userInfo, oauthApp });
        }
        if (managedOAuthSource === 'pending') {
            await managedOAuthCore.migratePendingManagedOAuth({
                rcAccountId: verifiedRcAccountId,
                platform
            });
        }
        return {
            userInfo,
            returnMessage
        };
    }
    else {
        return {
            userInfo: null,
            returnMessage
        }
    }
}

/**
 * @param {ApiKeyLoginParams} params
 * @returns {Promise<AuthHandlerResult>}
 */
async function onApiKeyLogin({ platform, hostname, apiKey, proxyId, rcAccountId, rcExtensionId, devRcAccountId, connectorId, isPrivate, canPersistManagedAuth = false, hashedRcExtensionId, additionalInfo }) {
    const platformModule = connectorRegistry.getConnector(platform);
    const loginDenial = await platformModule.validateApiKeyLogin?.({ rcAccountId, rcExtensionId });
    if (loginDenial) {
        return { userInfo: null, returnMessage: loginDenial };
    }
    const validateUserSave = platformModule.validateApiKeyUserSave?.bind(platformModule);
    let resolvedAdditionalInfo = {
        ...(additionalInfo ?? {})
    };
    if (resolvedAdditionalInfo.apiKey === undefined && apiKey !== undefined) {
        resolvedAdditionalInfo.apiKey = apiKey;
    }
    let resolvedApiKey = apiKey;
    /** @type {Array<Record<string, unknown>>} */
    let managedFieldDefinitions = [];
    if (rcAccountId) {
        managedFieldDefinitions = await managedAuthCore.getManagedFieldDefinitions({ rcAccountId, devRcAccountId, platform, connectorId, isPrivate });
        const shouldFallbackToManualAuth = managedFieldDefinitions.length > 0
            && await managedAuthCore.hasManagedAuthLoginFailure({ rcAccountId, platform, rcExtensionId });
        const managedAuthResult = await managedAuthCore.resolveApiKeyLoginFields({
            platform,
            rcAccountId,
            rcExtensionId,
            devRcAccountId,
            connectorId,
            isPrivate,
            apiKey,
            additionalInfo: resolvedAdditionalInfo,
            preferSubmittedValuesForManagedFields: shouldFallbackToManualAuth
        });
        resolvedAdditionalInfo = managedAuthResult.resolvedAdditionalInfo;
        resolvedApiKey = managedAuthResult.resolvedApiKey;
        const missingRequiredFieldConsts = managedAuthResult.missingRequiredFieldConsts;
        if (missingRequiredFieldConsts.length > 0) {
            return {
                userInfo: null,
                returnMessage: {
                    messageType: 'warning',
                    message: 'Missing required authentication fields.',
                    ttl: 3000,
                    missingRequiredFieldConsts
                }
            };
        }
    }
    const basicAuth = platformModule.getBasicAuth({ apiKey: resolvedApiKey });
    const { successful, platformUserInfo, returnMessage } = await platformModule.getUserInfo({
        authHeader: `Basic ${basicAuth}`,
        hostname,
        platform,
        additionalInfo: resolvedAdditionalInfo,
        apiKey: resolvedApiKey,
        proxyId
    });
    if (successful) {
        if (!validateUserSave) {
            await managedAuthCore.clearManagedAuthLoginFailure({ rcAccountId, platform, rcExtensionId });
        }
        let userInfo = null;
        try {
            const saveResult = await saveUserInfo({
                platformUserInfo,
                platform,
                hostname,
                proxyId,
                hashedRcExtensionId,
                rcAccountId,
                accessToken: platformUserInfo.overridingApiKey ?? resolvedApiKey
            }, validateUserSave);
            if (!saveResult.userInfo) {
                return saveResult;
            }
            userInfo = saveResult.userInfo;
        }
        catch (error) {
            return {
                userInfo: null,
                ...handleDatabaseError(error, 'Error saving user info')
            };
        }
        if (validateUserSave) {
            await managedAuthCore.clearManagedAuthLoginFailure({ rcAccountId, platform, rcExtensionId });
        }
        if (platformModule.postSaveUserInfo) {
            userInfo = await platformModule.postSaveUserInfo({ userInfo });
        }
        if (canPersistManagedAuth && managedFieldDefinitions.length > 0) {
            /** @type {{ org: Record<string, unknown>, user: Record<string, unknown> }} */
            const submittedManagedValues = { org: {}, user: {} };
            managedFieldDefinitions.forEach(field => {
                const fieldConst = String(field.const ?? '');
                const submittedValue = additionalInfo?.[fieldConst];
                if (!fieldConst || submittedValue === undefined || submittedValue === null || submittedValue === '') {
                    return;
                }
                if (field.managedScope === 'account') {
                    submittedManagedValues.org[fieldConst] = submittedValue;
                }
                else if (field.managedScope === 'user') {
                    submittedManagedValues.user[fieldConst] = submittedValue;
                }
            });
            await managedAuthCore.persistSubmittedManagedValues({
                platform,
                rcAccountId,
                rcExtensionId,
                submittedManagedValues
            });
        }
        return {
            userInfo,
            returnMessage
        };
    }
    if (managedFieldDefinitions.length > 0) {
        await managedAuthCore.markManagedAuthLoginFailure({ rcAccountId, platform, rcExtensionId });
    }
    return {
        userInfo: null,
        returnMessage
    }
}

async function saveUserInfo(params: SaveUserInfoParams, validateUserSave?: ValidateApiKeyUserSave) {
    if (validateUserSave) {
        return UserModel.sequelize.transaction((transaction: Transaction) => persistUserInfo(params, validateUserSave, transaction));
    }
    return persistUserInfo(params);
}

async function persistUserInfo({ platformUserInfo, platform, hostname, accessToken, refreshToken, tokenExpiry, rcAccountId, hashedRcExtensionId, proxyId }: SaveUserInfoParams, validateUserSave?: ValidateApiKeyUserSave, transaction?: Transaction) {
    const id = platformUserInfo.id;
    const name = platformUserInfo.name;
    const existingUser = transaction
        ? await UserModel.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE })
        : await UserModel.findByPk(id);
    const saveDenial = await validateUserSave?.({ existingUser, platformUserInfo, rcAccountId, accessToken });
    if (saveDenial) {
        return { userInfo: null, returnMessage: saveDenial };
    }
    const timezoneName = platformUserInfo.timezoneName;
    const timezoneOffset = platformUserInfo.timezoneOffset;
    const platformAdditionalInfo = platformUserInfo.platformAdditionalInfo || {};
    platformAdditionalInfo.proxyId = proxyId;
    const writeOptions = transaction ? [{ transaction }] : [];
    if (existingUser) {
        await existingUser.update(
            {
                platform,
                hostname,
                timezoneName,
                timezoneOffset,
                accessToken,
                refreshToken,
                tokenExpiry,
                ...(rcAccountId !== undefined ? { rcAccountId } : {}),
                ...(hashedRcExtensionId !== undefined ? { hashedRcExtensionId } : {}),
                platformAdditionalInfo: {
                    ...existingUser.platformAdditionalInfo, // keep existing platformAdditionalInfo
                    ...platformAdditionalInfo,
                }
            },
            ...writeOptions
        );
    }
    else {
        await UserModel.create({
            id,
            hostname,
            timezoneName,
            timezoneOffset,
            platform,
            accessToken,
            refreshToken,
            tokenExpiry,
            rcAccountId,
            hashedRcExtensionId,
            platformAdditionalInfo,
            userSettings: {}
        }, ...writeOptions);
    }
    return { userInfo: { id, name } };
}

/**
 * @param {LicenseStatusParams} params
 * @returns {Promise<unknown>}
 */
async function getLicenseStatus({ userId, platform }) {
    const user = await UserModel.findByPk(userId);
    if (!user) {
        return {
            isLicenseValid: false,
            licenseStatus: 'Invalid (User not found)',
            licenseStatusDescription: ''
        }
    }
    const platformModule = connectorRegistry.getConnector(platform);
    const licenseStatus = await platformModule.getLicenseStatus({ userId, platform, user });
    return licenseStatus;
}

// Just for oauth ATM
/**
 * @param {AuthValidationParams} params
 * @returns {Promise<AuthValidationResult>}
 */
async function authValidation({ platform, userId }) {
    let existingUser = await UserModel.findOne({
        where: {
            [Op.and]: [
                {
                    id: userId,
                    platform
                }
            ]
        }
    });
    if (existingUser) {
        const platformModule = connectorRegistry.getConnector(platform);
        const proxyId = existingUser?.platformAdditionalInfo?.proxyId;
        const managedOAuthResult = await managedOAuthCore.resolveManagedOAuthInfo({
            rcAccountId: existingUser.rcAccountId,
            platform
        });
        const oauthInfo = managedOAuthResult.oauthInfo ?? await platformModule.getOauthInfo({ tokenUrl: existingUser?.platformAdditionalInfo?.tokenUrl, hostname: existingUser?.hostname, proxyId });
        const oauthApp = oauth.getOAuthApp(oauthInfo);
        existingUser = await oauth.checkAndRefreshAccessToken(oauthApp, existingUser);
        const { successful, returnMessage, status } = await platformModule.authValidation({ user: existingUser });
        return {
            successful,
            returnMessage,
            status,
            failReason: successful ? '' : 'CRM. API failed'
        }
    }
    else {
        return {
            successful: false,
            status: 404,
            failReason: 'App Connect. User not found in database'
        }
    }
}

// Ringcentral
/**
 * @param {RingcentralOAuthCallbackParams} params
 * @returns {Promise<void>}
 */
async function onRingcentralOAuthCallback({ code, rcAccountId }) {
    if (!process.env.RINGCENTRAL_SERVER || !process.env.RINGCENTRAL_CLIENT_ID || !process.env.RINGCENTRAL_CLIENT_SECRET) {
        return;
    }
    const rcSDK = new RingCentral({
        server: process.env.RINGCENTRAL_SERVER,
        clientId: process.env.RINGCENTRAL_CLIENT_ID,
        clientSecret: process.env.RINGCENTRAL_CLIENT_SECRET,
        redirectUri: `${process.env.APP_SERVER}/ringcentral/oauth/callback`
    });
    const { access_token, refresh_token, expire_time } = await rcSDK.generateToken({ code });
    const hashedRcAccountId = getHashValue(rcAccountId, process.env.HASH_KEY);
    await adminCore.updateAdminRcTokens({
        hashedRcAccountId,
        adminAccessToken: access_token,
        adminRefreshToken: refresh_token,
        adminTokenExpiry: expire_time
    });
}

exports.onOAuthCallback = onOAuthCallback;
exports.onApiKeyLogin = onApiKeyLogin;
exports.authValidation = authValidation;
exports.getLicenseStatus = getLicenseStatus;
exports.onRingcentralOAuthCallback = onRingcentralOAuthCallback;

export { };
