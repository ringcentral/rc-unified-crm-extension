// @ts-check

import type { Request, Response } from 'express';
import type {
    AdminManagedOAuthCacheRequest,
    AdminSettingsUpdateRequest,
    AdminSuccessMessage,
    AppointmentActionResponse,
    AppointmentCreateResponse,
    AppointmentListResponse,
    AppointmentRange,
    AppointmentRecordResponse,
    ApiKeyLoginRequest,
    ApiKeyLoginResponse,
    AuthValidationResponse,
    BasicMutationResponse,
    CallDispositionRequest,
    CallLogMutationResponse,
    DebugReportUrlResponse,
    HealthResponse,
    ImplementedInterfacesResponse,
    ManagedAuthStateResponse,
    ManagedAuthAdminResponse,
    ManagedAuthOptionsRequest,
    ManagedAuthOptionsResponse,
    ManagedAuthUpdateRequest,
    ManagedOAuthStateResponse,
    MessageLogMatchResponse,
    MessageLogResponse,
    PluginMutationResponse,
    PluginRegisterRequest,
    ReleaseNotesResponse,
    ServerVersionInfoResponse,
    UserInfoHashResponse,
    UserSettings,
    UserSettingsEnvelope,
    UserSettingsUpdateRequest,
} from './contracts';
import {
    AppointmentActionResponseSchema,
    AppointmentCreateResponseSchema,
    AppointmentCreateRequestSchema,
    AppointmentListResponseSchema,
    AppointmentPatchRequestSchema,
    AppointmentRangeSchema,
    AppointmentRecordResponseSchema,
    AppointmentStatusRequestSchema,
    MessageLogMatchRequestSchema,
} from './contracts';

const express = /** @type {any} */ (require('express'));
const cors = /** @type {any} */ (require('cors'));
const bodyParser = /** @type {any} */ (require('body-parser'));
require('body-parser-xml')(bodyParser);
const dynamoose = /** @type {any} */ (require('dynamoose'));
const { DynamoDB } = /** @type {any} */ (require('@aws-sdk/client-dynamodb'));
const axios = /** @type {any} */ (require('axios'));
const { UserModel } = /** @type {any} */ (require('./models/userModel'));
const { LlmSessionModel } = /** @type {any} */ (require('./models/llmSessionModel'));
const { CallDownListModel } = /** @type {any} */ (require('./models/callDownListModel'));
const { CallLogModel } = /** @type {any} */ (require('./models/callLogModel'));
const { MessageLogModel } = /** @type {any} */ (require('./models/messageLogModel'));
const { AdminConfigModel } = /** @type {any} */ (require('./models/adminConfigModel'));
const { CacheModel } = /** @type {any} */ (require('./models/cacheModel'));
const { AccountDataModel } = /** @type {any} */ (require('./models/accountDataModel'));
const jwt = /** @type {any} */ (require('./lib/jwt'));
const logCore = /** @type {any} */ (require('./handlers/log'));
const contactCore = /** @type {any} */ (require('./handlers/contact'));
const appointmentCore: typeof import('./handlers/appointment') = require('./handlers/appointment');
const authCore = /** @type {any} */ (require('./handlers/auth'));
const adminCore = /** @type {any} */ (require('./handlers/admin'));
const userCore = /** @type {any} */ (require('./handlers/user'));
const dispositionCore = /** @type {any} */ (require('./handlers/disposition'));
const mock = /** @type {any} */ (require('./connector/mock'));
const proxyConnector = /** @type {any} */ (require('./connector/proxy'));
const releaseNotes = require('./releaseNotes.json');
const { pluginErrorCode } = require('./lib/pluginAnalytics');
const analytics = /** @type {any} */ (require('./lib/analytics'));
const util = /** @type {any} */ (require('./lib/util'));
const connectorRegistry = /** @type {any} */ (require('./connector/registry'));
const calldown = /** @type {any} */ (require('./handlers/calldown'));
const mcpHandler = /** @type {any} */ (require('./mcp/mcpHandler'));
const logger = /** @type {any} */ (require('./lib/logger'));
const { CRM_ERROR_CODE, JWT_LIFETIME_SECONDS, JWT_REFRESH_AFTER_SECONDS } = require('./lib/constants');
const { DebugTracer } = /** @type {any} */ (require('./lib/debugTracer'));
const s3ErrorLogReport = /** @type {any} */ (require('./lib/s3ErrorLogReport'));
const pluginCore = /** @type {any} */ (require('./handlers/plugin'));
const { sequelize } = /** @type {any} */ (require('./models/sequelize'));
const { runCallLogsSchemaMigration } = /** @type {any} */ (require('./lib/migrateCallLogsSchema'));
const { migrateMessageLogsSchema } = /** @type {any} */ (require('./lib/migrateMessageLogsSchema'));
const { migrateCallDownListSchema } = /** @type {any} */ (require('./lib/migrateCallDownListSchema'));
const { migrateOAuthTokenSchema } = require('./lib/migrateOAuthTokenStorage');
const { assertTokenEncryptionKeyConfigured } = require('./lib/tokenEncryption');
const { handleDatabaseError } = /** @type {any} */ (require('./lib/errorHandler'));
const { claimAuthSession, updateAuthSession } = require('./lib/authSession');
const managedAuthCore = /** @type {any} */ (require('./handlers/managedAuth'));
const managedOAuthCore = /** @type {any} */ (require('./handlers/managedOAuth'));
const accountDataCore = /** @type {any} */ (require('./handlers/accountData'));
const {
    MCP_OAUTH_REQUIRED_MESSAGE,
    MCP_OAUTH_STALE_CLIENT_MESSAGE,
    getMcpOAuthChallengeHeader,
    buildMcpOAuthError,
} = /** @type {any} */ (require('./mcp/lib/oauthError'));

/** @type {any} */
let packageJson = null;
try {
    packageJson = require('./package.json');
}
catch (e) {
    logger.error('Error loading package.json', { stack: e.stack });
    const fallbackPackageJsonPath = '../package.json';
    packageJson = require(fallbackPackageJsonPath);
}

// For using dynamodb in local env
// AWS SDK v3 requires a region even for local; ddb.local() omits it, so set manually.
if (process.env.DYNAMODB_LOCALHOST) {
    dynamoose.aws.ddb.set(new DynamoDB({
        endpoint: process.env.DYNAMODB_LOCALHOST,
        region: 'local',
        credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }));
}
// log axios requests
if (process.env.IS_PROD === 'false') {
    axios.interceptors.request.use(request => {
        console.log('Request:', `[${request.method}]`, request.url);
        return request;
    });
}
axios.defaults.headers.common['Unified-CRM-Extension-Version'] = packageJson.version;

async function initDB() {
    if (!process.env.DISABLE_SYNC_DB_TABLE) {
        logger.info('creating db tables if not exist...');
        await UserModel.sync();
        await LlmSessionModel.sync();
        await CallLogModel.sync();
        await MessageLogModel.sync();
        await migrateMessageLogsSchema(sequelize);
        await AdminConfigModel.sync();
        await migrateOAuthTokenSchema(sequelize);
        await CacheModel.sync();
        await CallDownListModel.sync();
        await migrateCallDownListSchema(sequelize);
        await AccountDataModel.sync();
    }
}

function getAnalyticsVariablesInReqHeaders({ headers }) {
    const hashedExtensionId = headers['rc-extension-id'];
    const hashedAccountId = headers['rc-account-id'];
    const rcAccountIdRaw = headers['rc-analytics-account-id'];
    const rcExtensionIdRaw = headers['rc-analytics-extension-id'];
    const ip = headers['x-forwarded-for']?.split(',')?.find(i => !i.startsWith('10.'));
    const userAgent = headers['user-agent'];
    const author = headers['developer-author-name'];
    const eventAddedVia = headers['eventAddedVia'];
    return {
        hashedAccountId,
        hashedExtensionId,
        rcAccountIdRaw,
        rcExtensionIdRaw,
        ip,
        userAgent,
        author,
        eventAddedVia
    }
}

// Refresh once the token is at least JWT_REFRESH_AFTER_SECONDS old, i.e. when 3 of its 4 weeks are left.
// Older 2-week tokens are always inside this window, so they move to 4-week tokens on their next request.
const JWT_REFRESH_THRESHOLD_SECONDS = JWT_LIFETIME_SECONDS - JWT_REFRESH_AFTER_SECONDS;
const JWT_LEGACY_LONG_LIVED_THRESHOLD_SECONDS = 365 * 24 * 60 * 60; // 1 year

function getBearerTokenFromRequest(req) {
    const authHeader = req.headers?.authorization || req.headers?.Authorization;
    if (!authHeader || typeof authHeader !== 'string') {
        return null;
    }
    const [scheme, token] = authHeader.split(' ');
    if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
        return null;
    }
    return token;
}

function normalizeTokenValue(value) {
    const token = Array.isArray(value) ? value[0] : value;
    if (typeof token !== 'string') {
        return token || null;
    }
    const trimmedToken = token.trim();
    return trimmedToken.toLowerCase().startsWith('bearer ')
        ? trimmedToken.slice('bearer '.length).trim()
        : trimmedToken;
}

function wrapDebugResponse(tracer: any, payload: any) {
    if (tracer) {
        return tracer.wrapResponse(payload);
    }
    return payload;
}

const CRM_SESSION_REVOKED_ERROR_CODE = CRM_ERROR_CODE.SESSION_REVOKED;

function sendCrmSessionRevokeResponse(res: any, tracer: any, payload: Record<string, unknown>) {
    return res.status(401).send(wrapDebugResponse(tracer, {
        ...payload,
        errorCode: CRM_SESSION_REVOKED_ERROR_CODE
    }));
}

function getErrorResponse(e: any) {
    if (e && e.message) {
        return e.message;
    }
    return e;
}

function getRcAccessTokenFromRequest(req) {
    return normalizeTokenValue(
        req.get?.('X-RC-Access-Token')
        || req.headers?.['x-rc-access-token']
        || req.body?.rcAccessToken
        || req.query?.rcAccessToken
    );
}

function getFirstQueryValue(value) {
    if (Array.isArray(value)) {
        return value[0];
    }
    if (value === undefined || value === null) {
        return undefined;
    }
    return value.toString();
}

function appendOAuthQueryParam(params, name, value) {
    const normalizedValue = getFirstQueryValue(value);
    if (normalizedValue) {
        params.set(name, normalizedValue);
    }
}

function normalizeJwtFromRequest(req, res, next) {
    if (req.path?.startsWith('/mcp')) {
        return next();
    }
    const originalBearerToken = getBearerTokenFromRequest(req);
    const queryToken = req.query?.jwtToken;
    let bearerToken = originalBearerToken;
    const isQueryAuth = !originalBearerToken && !!queryToken;

    // Backward compatibility: promote query jwtToken to Authorization Bearer.
    if (isQueryAuth) {
        req.headers.authorization = `Bearer ${queryToken}`;
        bearerToken = queryToken;
    }

    const token = bearerToken;

    if (!token) {
        return next();
    }

    const decodedToken = jwt.decodeJwt(token);
    if (!decodedToken?.id) {
        req.invalidJwtToken = true;
        if (originalBearerToken && req.query?.jwtToken) {
            delete req.query.jwtToken;
        }
        return next();
    }

    req.jwtToken = token;
    req.jwtAuth = decodedToken;

    if (typeof decodedToken.exp === 'number') {
        const now = Math.floor(Date.now() / 1000);
        const timeLeft = decodedToken.exp - now;
        const shouldRefreshNearExpiry = timeLeft <= JWT_REFRESH_THRESHOLD_SECONDS;
        if (shouldRefreshNearExpiry) {
            const refreshedToken = jwt.generateJwt({
                id: decodedToken.id.toString(),
                platform: decodedToken.platform
            });
            res.setHeader('x-refreshed-jwt-token', refreshedToken);
            req.headers.authorization = `Bearer ${refreshedToken}`;
            if (isQueryAuth && req.query?.jwtToken) {
                req.query.jwtToken = refreshedToken;
            }
            req.jwtToken = refreshedToken;
            req.jwtAuth = jwt.decodeJwt(refreshedToken) || decodedToken;
        }
    }
    return next();
}

// Create a router with all core routes
function createCoreRouter() {
    const router = express.Router();
    router.use(normalizeJwtFromRequest);

    // Move all app.get, app.post, etc. to router.get, router.post, etc.
    router.get('/releaseNotes', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('releaseNotes:start', { query: req.query });
        const globalReleaseNotes = releaseNotes;
        const connectorReleaseNotes = connectorRegistry.getReleaseNotes();
        const mergedReleaseNotes: ReleaseNotesResponse = {};
        const versions = Object.keys(connectorReleaseNotes);
        for (const version of versions) {
            mergedReleaseNotes[version] = {
                global: globalReleaseNotes[version]?.global ?? [],
                ...(connectorReleaseNotes[version] ?? {})
            };
        }
        res.json(wrapDebugResponse(tracer, mergedReleaseNotes ?? {}));
    });
    // Obsolete
    router.get('/crmManifest', (req, res) => {
        try {
            const platformName = req.query.platformName || 'default';
            const crmManifest = connectorRegistry.getManifest(platformName);
            if (crmManifest) {
                // Override app server url for local development
                if (process.env.OVERRIDE_APP_SERVER) {
                    crmManifest.serverUrl = process.env.OVERRIDE_APP_SERVER;
                }
                // Override server side logging server url for local development
                if (process.env.OVERRIDE_SERVER_SIDE_LOGGING_SERVER && crmManifest.platforms) {
                    Object.keys(crmManifest.platforms).forEach(platformName => {
                        const platform = crmManifest.platforms[platformName];
                        if (platform.serverSideLogging) {
                            platform.serverSideLogging.url = process.env.OVERRIDE_SERVER_SIDE_LOGGING_SERVER;
                        }
                    });
                }
                if (!crmManifest.author?.name) {
                    throw 'author name is required';
                }
                res.json(crmManifest);
            }
            else {
                res.status(400).send('Platform not found');
            }
        }
        catch (e) {
            logger.error('Error getting crm manifest', { stack: e.stack });
            res.status(400).send('Platform not found');
        }
    });
    router.get('/isAlive', (_req: Request, res: Response<HealthResponse>) => {
        res.type('text/plain').send('OK');
    });
    router.get('/implementedInterfaces', (
        req: Request<Record<string, never>, unknown, never, { platform?: string }>,
        res: Response,
    ) => {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('implementedInterfaces:start', { query: req.query });
        try {
            const platform = req.query.platform;
            if (platform) {
                const platformModule = connectorRegistry.getConnector(platform);
                const authType = platformModule.getAuthType();
                const result: ImplementedInterfacesResponse = {
                    getAuthType: !!platformModule.getAuthType,
                    ...(authType === 'oauth' ? { getOauthInfo: !!platformModule.getOauthInfo } : {}),
                    ...(authType === 'apiKey' ? { getBasicAuth: !!platformModule.getBasicAuth } : {}),
                    getUserInfo: !!platformModule.getUserInfo,
                    createCallLog: !!platformModule.createCallLog,
                    ...(typeof platformModule.canResolveCallLogContact === 'function' ? { canResolveCallLogContact: true } : {}),
                    updateCallLog: !!platformModule.updateCallLog,
                    getCallLog: !!platformModule.getCallLog,
                    createMessageLog: !!platformModule.createMessageLog,
                    updateMessageLog: !!platformModule.updateMessageLog,
                    createContact: !!platformModule.createContact,
                    findContact: !!platformModule.findContact,
                    listAppointments: !!platformModule.listAppointments,
                    createAppointment: !!platformModule.createAppointment,
                    updateAppointment: !!platformModule.updateAppointment,
                    refreshAppointment: !!platformModule.refreshAppointment,
                    confirmAppointment: !!platformModule.confirmAppointment,
                    cancelAppointment: !!platformModule.cancelAppointment,
                    createCallback: !!platformModule.createCallback,
                    updateCallback: !!platformModule.updateCallback,
                    markCalledCallback: !!platformModule.markCalledCallback,
                    deleteCallback: !!platformModule.deleteCallback,
                    unAuthorize: !!platformModule.unAuthorize,
                    upsertCallDisposition: !!platformModule.upsertCallDisposition,
                    findContactWithName: !!platformModule.findContactWithName,
                    getContactWidget: !!platformModule.getContactWidget,
                    getUserList: !!platformModule.getUserList,
                    getManagedAuthOptions: !!platformModule.getManagedAuthOptions,
                    getLicenseStatus: !!platformModule.getLicenseStatus,
                    getLogFormatType: !!platformModule.getLogFormatType,
                    refreshUserInfo: !!platformModule.refreshUserInfo,
                    cacheCallNote: !!process.env.USE_CACHE,
                };
                res.status(200).send(wrapDebugResponse(tracer, result));
            }
            else {
                tracer?.trace('implementedInterfaces:noPlatform', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please provide platform.'));
                return;
            }
        }
        catch (e) {
            tracer?.traceError('implementedInterfaces:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    router.get('/licenseStatus', async (req, res) => {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('licenseStatus:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('licenseStatus:invalidJwtToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Invalid JWT token'));
                    success = false;
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                if (!userId) {
                    tracer?.trace('licenseStatus:noUserId', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'No user ID'));
                    success = true;
                }
                const licenseStatus = await authCore.getLicenseStatus({ userId, platform });
                res.status(200).send(wrapDebugResponse(tracer, licenseStatus));
                success = true;
            }
            else {
                res.status(200).send(wrapDebugResponse(tracer, {
                    isLicenseValid: false,
                    licenseStatus: 'Invalid (Invalid user session)',
                    licenseStatusDescription: ''
                }));
                success = true;
            }
        }
        catch (e) {
            res.status(200).send(wrapDebugResponse(tracer, {
                isLicenseValid: false,
                licenseStatus: 'Invalid (Connect to get license status)',
                licenseStatusDescription: ''
            }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Check license status',
            interfaceName: 'checkLicenseStatus',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });
    router.get('/authValidation', async (req, res) => {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('authValidation:start', { query: req.query });
        let platformName = null;
        let success = false;
        let validationPass = false;
        let reason = '';
        let statusCode = 200;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('authValidation:invalidJwtToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Invalid JWT token'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, returnMessage, failReason, status } = await authCore.authValidation({ platform, userId });
                success = true;
                validationPass = successful;
                reason = failReason;
                statusCode = status;
                const response = { successful, returnMessage } satisfies AuthValidationResponse;
                res.status(200).send(wrapDebugResponse(tracer, response));
            }
            else {
                tracer?.trace('authValidation:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Auth validation failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('authValidation:error', e);
            statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Auth validation',
            interfaceName: 'authValidation',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                validationPass,
                reason,
                statusCode
            },
            eventAddedVia
        });
    });
    router.get('/apiKeyManagedAuthState', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('apiKeyManagedAuthState:start', { query: req.query });
        try {
            const platform = req.query.platform;
            const rcAccessToken = getRcAccessTokenFromRequest(req);
            if (!platform) {
                res.status(400).send(wrapDebugResponse(tracer, 'Missing platform name'));
                return;
            }
            if (!rcAccessToken) {
                res.status(400).send(wrapDebugResponse(tracer, 'Missing RingCentral access token'));
                return;
            }
            const { rcAccountId, rcExtensionId } = await adminCore.validateRcUserToken({ rcAccessToken });
            const managedAuthState: ManagedAuthStateResponse = await managedAuthCore.getManagedAuthState({
                platform,
                rcAccountId,
                rcExtensionId,
                devRcAccountId: req.query.devRcAccountId,
                connectorId: req.query.connectorId,
                isPrivate: req.query.isPrivate === 'true'
            });
            res.status(200).send(wrapDebugResponse(tracer, managedAuthState));
        }
        catch (e) {
            logger.error('Get API key managed auth state failed', { stack: e.stack });
            tracer?.traceError('apiKeyManagedAuthState:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    router.get('/oauthManagedAuthState', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('oauthManagedAuthState:start', { query: req.query });
        try {
            const platform = req.query.platform;
            const rcAccessToken = getRcAccessTokenFromRequest(req);
            if (!platform) {
                res.status(400).send(wrapDebugResponse(tracer, 'Missing platform name'));
                return;
            }
            if (!rcAccessToken) {
                res.status(400).send(wrapDebugResponse(tracer, 'Missing RingCentral access token'));
                return;
            }
            const { rcAccountId } = await adminCore.validateRcUserToken({ rcAccessToken });
            const adminValidation = await adminCore.validateAdminRole({ rcAccessToken });
            const state: ManagedOAuthStateResponse = await managedOAuthCore.getManagedOAuthState({
                platform,
                rcAccountId,
                isAdmin: !!adminValidation.isValidated
            });
            res.status(200).send(wrapDebugResponse(tracer, state));
        }
        catch (e) {
            logger.error('Get managed OAuth state failed', { stack: e.stack });
            tracer?.traceError('oauthManagedAuthState:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    // Obsolete
    router.get('/serverVersionInfo', (_req: Request, res: Response) => {
        const defaultCrmManifest = connectorRegistry.getManifest('default');
        res.send({
            version: defaultCrmManifest?.version ?? 'unknown',
        } satisfies ServerVersionInfoResponse);
    });
    router.post('/admin/settings', async function (
        req: Request<Record<string, never>, unknown, AdminSettingsUpdateRequest>,
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('setAdminSettings:start', { body: req.body });
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
            const hashedRcAccountId = util.getHashValue(rcAccountId, process.env.HASH_KEY);
            if (isValidated) {
                await adminCore.upsertAdminSettings({ hashedRcAccountId, adminSettings: req.body.adminSettings });
                const response = 'Admin settings updated' satisfies AdminSuccessMessage;
                res.status(200).send(wrapDebugResponse(tracer, response));
                success = true;
            }
            else {
                tracer?.trace('setAdminSettings:adminValidationFailed', {});
                res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Set admin settings failed', { stack: e.stack });
            tracer?.traceError('setAdminSettings:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Set admin settings',
            interfaceName: 'setAdminSettings',
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.get('/admin/settings', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getAdminSettings:start', { query: req.query });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                platformName = unAuthData?.platform ?? 'Unknown';
                const user = await UserModel.findByPk(unAuthData?.id);
                if (!user) {
                    tracer?.trace('getAdminSettings:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
                const hashedRcAccountId = util.getHashValue(rcAccountId, process.env.HASH_KEY);
                if (isValidated) {
                    const adminSettings = await adminCore.getAdminSettings({ hashedRcAccountId });
                    if (adminSettings) {
                        res.status(200).send(wrapDebugResponse(tracer, adminSettings));
                    }
                    else {
                        res.status(200).send(wrapDebugResponse(tracer, {
                            customConnector: null,
                            userSettings: {}
                        }));
                    }
                    success = true;
                }
                else {
                    tracer?.trace('getAdminSettings:adminValidationFailed', {});
                    res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                    success = true;
                }
            }
            else {
                tracer?.trace('getAdminSettings:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            console.log(`${e.stack}`);
            tracer?.traceError('getAdminSettings:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get admin settings',
            interfaceName: 'getAdminSettings',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.get('/admin/managedAuth', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getAdminManagedAuth:start', { query: req.query });
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (!jwtToken) {
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                return;
            }
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
            if (!isValidated) {
                res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                return;
            }
            const managedAuthSettings: ManagedAuthAdminResponse = await managedAuthCore.getManagedAuthAdminSettings({
                platform: user.platform,
                rcAccountId,
                devRcAccountId: req.query.devRcAccountId,
                connectorId: req.query.connectorId,
                isPrivate: req.query.isPrivate === 'true'
            });
            res.status(200).send(wrapDebugResponse(tracer, managedAuthSettings));
        }
        catch (e) {
            logger.error('Get managed auth settings failed', { stack: e.stack });
            tracer?.traceError('getAdminManagedAuth:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    router.post('/admin/managedAuth/options', async function (
        req: Request<Record<string, never>, unknown, ManagedAuthOptionsRequest>,
        res: Response,
    ) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getAdminManagedAuthOptions:start', {
            query: req.query,
            fieldConst: req.body?.fieldConst,
        });
        try {
            const platform = req.query.platform;
            if (typeof platform !== 'string' || !platform) {
                res.status(400).send(wrapDebugResponse(tracer, 'Missing platform name'));
                return;
            }
            if (!req.body?.fieldConst) {
                res.status(400).send(wrapDebugResponse(tracer, 'Missing managed auth field'));
                return;
            }
            const { rcAccountId } = await adminCore.validateRcUserToken({
                rcAccessToken: getRcAccessTokenFromRequest(req),
            });
            if (!rcAccountId) {
                res.status(403).send(wrapDebugResponse(tracer, 'RingCentral user validation failed'));
                return;
            }
            const options: ManagedAuthOptionsResponse = await managedAuthCore.getManagedAuthOptions({
                platform,
                rcAccountId,
                devRcAccountId: req.query.devRcAccountId,
                connectorId: req.query.connectorId,
                isPrivate: req.query.isPrivate === 'true',
                fieldConst: req.body.fieldConst,
                accountValues: req.body.accountValues,
            });
            res.status(200).send(wrapDebugResponse(tracer, options));
        }
        catch (e) {
            logger.error('Get managed auth options failed', { stack: e.stack });
            tracer?.traceError('getAdminManagedAuthOptions:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    router.post('/admin/managedAuth', async function (
        req: Request<Record<string, never>, unknown, ManagedAuthUpdateRequest> & { jwtToken?: string },
        res: Response,
    ) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('setAdminManagedAuth:start', { body: { scope: req.body?.scope, rcExtensionId: req.body?.rcExtensionId } });
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (!jwtToken) {
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                return;
            }
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
            if (!isValidated) {
                res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                return;
            }
            if (req.body?.scope === 'user') {
                await managedAuthCore.upsertUserManagedAuthValues({
                    rcAccountId,
                    platform: user.platform,
                    rcExtensionId: req.body?.rcExtensionId,
                    rcUserName: req.body?.rcUserName,
                    values: req.body?.values ?? {},
                    fieldsToRemove: req.body?.fieldsToRemove ?? []
                });
            }
            else {
                await managedAuthCore.upsertOrgManagedAuthValues({
                    rcAccountId,
                    platform: user.platform,
                    values: req.body?.values ?? {},
                    fieldsToRemove: req.body?.fieldsToRemove ?? []
                });
            }
            const response = 'Shared authentication updated' satisfies AdminSuccessMessage;
            res.status(200).send(wrapDebugResponse(tracer, response));
        }
        catch (e) {
            logger.error('Set managed auth settings failed', { stack: e.stack });
            tracer?.traceError('setAdminManagedAuth:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    router.post('/admin/managedOAuth/cache', async function (
        req: Request<Record<string, never>, unknown, AdminManagedOAuthCacheRequest>,
        res: Response,
    ) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('setAdminManagedOAuthCache:start', {
            body: {
                hasValues: !!req.body?.values,
                valueKeys: Object.keys(req.body?.values ?? {}).filter(key => key !== 'clientSecret')
            }
        });
        try {
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
            if (!isValidated) {
                res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                return;
            }
            await managedOAuthCore.upsertPendingManagedOAuth({
                rcAccountId: rcAccountId?.toString(),
                values: req.body?.values ?? {}
            });
            const response = { successful: true } satisfies BasicMutationResponse;
            res.status(200).send(wrapDebugResponse(tracer, response));
        }
        catch (e) {
            logger.error('Set managed OAuth pending cache failed', { stack: e.stack });
            tracer?.traceError('setAdminManagedOAuthCache:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    router.delete('/admin/managedOAuth/cache', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('deleteAdminManagedOAuthCache:start', {});
        try {
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
            if (!isValidated) {
                res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                return;
            }
            await managedOAuthCore.clearPendingManagedOAuth({ rcAccountId: rcAccountId?.toString() });
            const response = { successful: true } satisfies BasicMutationResponse;
            res.status(200).send(wrapDebugResponse(tracer, response));
        }
        catch (e) {
            logger.error('Delete managed OAuth pending cache failed', { stack: e.stack });
            tracer?.traceError('deleteAdminManagedOAuthCache:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    router.delete('/admin/managedOAuth/account', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('deleteAdminManagedOAuthAccount:start', { query: req.query });
        try {
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
            if (!isValidated) {
                res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                return;
            }
            if (!req.query.platform) {
                res.status(400).send(wrapDebugResponse(tracer, 'Missing platform name'));
                return;
            }
            await managedOAuthCore.resetManagedOAuth({
                rcAccountId: rcAccountId?.toString(),
                platform: req.query.platform
            });
            const response = { successful: true } satisfies BasicMutationResponse;
            res.status(200).send(wrapDebugResponse(tracer, response));
        }
        catch (e) {
            logger.error('Delete managed OAuth account failed', { stack: e.stack });
            tracer?.traceError('deleteAdminManagedOAuthAccount:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    });
    router.post('/admin/userMapping', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getUserMapping:start', { query: req.query });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                platformName = unAuthData?.platform ?? 'Unknown';
                const user = await UserModel.findByPk(unAuthData?.id);
                if (!user) {
                    tracer?.trace('getUserMapping:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
                const hashedRcAccountId = util.getHashValue(rcAccountId, process.env.HASH_KEY);
                if (isValidated) {
                    const userMapping = await adminCore.getUserMapping({ user, hashedRcAccountId, rcExtensionList: req.body.rcExtensionList });
                    if (userMapping?.isRevokeUserSession) {
                        sendCrmSessionRevokeResponse(res, tracer, userMapping);
                        success = false;
                    }
                    else {
                        res.status(200).send(wrapDebugResponse(tracer, userMapping));
                        success = true;
                    }
                }
                else {
                    tracer?.trace('getUserMapping:adminValidationFailed', {});
                    res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                    success = true;
                }
            }
            else {
                tracer?.trace('getUserMapping:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Get user mapping failed', { stack: e.stack });
            tracer?.traceError('getUserMapping:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get user mapping',
            interfaceName: 'getUserMapping',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.post('/admin/reinitializeUserMapping', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('reinitializeUserMapping:start', { body: req.body });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                platformName = unAuthData?.platform ?? 'Unknown';
                const user = await UserModel.findByPk(unAuthData?.id);
                if (!user) {
                    tracer?.trace('reinitializeUserMapping:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: getRcAccessTokenFromRequest(req) });
                const hashedRcAccountId = util.getHashValue(rcAccountId, process.env.HASH_KEY);
                if (isValidated) {
                    const userMapping = await adminCore.reinitializeUserMapping({ user, hashedRcAccountId, rcExtensionList: req.body.rcExtensionList });
                    if (userMapping?.isRevokeUserSession) {
                        sendCrmSessionRevokeResponse(res, tracer, userMapping);
                        success = false;
                    }
                    else {
                        res.status(200).send(wrapDebugResponse(tracer, userMapping));
                        success = true;
                    }
                }
                else {
                    tracer?.trace('reinitializeUserMapping:adminValidationFailed', {});
                    res.status(403).send(wrapDebugResponse(tracer, 'Admin validation failed'));
                    success = true;
                }
            }
            else {
                tracer?.trace('reinitializeUserMapping:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Reinitialize user mapping failed', { stack: e.stack });
            tracer?.traceError('reinitializeUserMapping:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Reinitialize user mapping',
            interfaceName: 'reinitializeUserMapping',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.get('/admin/serverLoggingSettings', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getServerLoggingSettings:start', { query: req.query });
        let platformName = null;
        let success = false;
        const jwtToken = req.jwtToken || req.query.jwtToken;
        if (!jwtToken) {
            tracer?.trace('getServerLoggingSettings:noToken', {});
            res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
            return;
        }
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const unAuthData = jwt.decodeJwt(jwtToken);
            if (!unAuthData?.id) {
                tracer?.trace('getServerLoggingSettings:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            platformName = unAuthData?.platform ?? 'Unknown';
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                tracer?.trace('getServerLoggingSettings:userNotFound', {});
                res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                return;
            }
            const serverLoggingSettings = await adminCore.getServerLoggingSettings({ user });
            res.status(200).send(wrapDebugResponse(tracer, serverLoggingSettings));
            success = true;
        }
        catch (e) {
            logger.error('Get server logging settings failed', { stack: e.stack });
            tracer?.traceError('getServerLoggingSettings:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get server logging settings',
            interfaceName: 'getServerLoggingSettings',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.post('/admin/serverLoggingSettings', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('setServerLoggingSettings:start', { body: req.body });
        let platformName = null;
        let success = false;
        const jwtToken = req.jwtToken || req.query.jwtToken;
        if (!jwtToken) {
            tracer?.trace('setServerLoggingSettings:noToken', {});
            res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
            return;
        }
        if (!req.body.additionalFieldValues) {
            tracer?.trace('setServerLoggingSettings:missingAdditionalFieldValues', {});
            res.status(400).send(wrapDebugResponse(tracer, 'Missing additionalFieldValues'));
            return;
        }
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const unAuthData = jwt.decodeJwt(jwtToken);
            if (!unAuthData?.id) {
                tracer?.trace('setServerLoggingSettings:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            platformName = unAuthData?.platform ?? 'Unknown';
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                tracer?.trace('setServerLoggingSettings:userNotFound', {});
                res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                return;
            }
            const { successful, returnMessage } = await adminCore.updateServerLoggingSettings({ user, additionalFieldValues: req.body.additionalFieldValues });
            res.status(200).send(wrapDebugResponse(tracer, { successful, returnMessage }));
            success = true;
        }
        catch (e) {
            logger.error('Set server logging settings failed', { stack: e.stack });
            tracer?.traceError('setServerLoggingSettings:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { successful: false, returnMessage: { messageType: 'warning', message: 'Server logging settings update failed', ttl: 5000 } }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Set server logging settings',
            interfaceName: 'setServerLoggingSettings',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    })
    router.get('/user/preloadSettings', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getUserSettingsByAdmin:start', { query: req.query });
        try {
            const rcAccessToken = getRcAccessTokenFromRequest(req);
            const rcAccountId = req.query.rcAccountId;
            if (rcAccessToken || rcAccountId) {
                const userSettings: UserSettingsEnvelope = await userCore.getUserSettingsByAdmin({ rcAccessToken, rcAccountId });
                res.status(200).send(wrapDebugResponse(tracer, userSettings));
            }
            else {
                tracer?.trace('getUserSettingsByAdmin:noRcAccessTokenOrRcAccountId', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Cannot find rc user login'));
            }
        }
        catch (e) {
            logger.error('Get user preload settings failed', { stack: e.stack });
            tracer?.traceError('getUserSettingsByAdmin:error', e);
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    }
    );
    router.post('/user/refreshInfo', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('refreshUserInfo:start', { body: req.body });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                platformName = unAuthData?.platform ?? 'Unknown';
                const userId = unAuthData?.id;
                const { successful, returnMessage } = await userCore.refreshUserInfo({ platform: platformName, userId, tracer });
                const response = { successful, returnMessage } satisfies BasicMutationResponse;
                res.status(200).send(wrapDebugResponse(tracer, response));
                success = true;
            }
            else {
                tracer?.trace('refreshUserInfo:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Refresh user info failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('refreshUserInfo:error', e, { platform: platformName });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Refresh user info',
            interfaceName: 'refreshUserInfo',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    })
    router.get('/user/settings', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getUserSettings:start', { query: req.query });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                platformName = unAuthData?.platform ?? 'Unknown';
                if (!unAuthData || !unAuthData?.id) {
                    tracer?.trace('getUserSettings:noToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const user = await UserModel.findByPk(unAuthData?.id);
                if (!user) {
                    tracer?.trace('getUserSettings:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                else {
                    const rcAccessToken = getRcAccessTokenFromRequest(req);
                    const rcAccountId = req.query.rcAccountId;
                    const userSettings: UserSettings = (
                        await userCore.getUserSettings({ user, rcAccessToken, rcAccountId })
                    ) ?? {};
                    success = true;
                    res.status(200).send(wrapDebugResponse(tracer, userSettings));
                }
            }
            else {
                success = false;
                tracer?.trace('getUserSettings:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
            }
        }
        catch (e) {
            logger.error('Get user settings failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('getUserSettings:error', e, { platform: platformName });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get user settings',
            interfaceName: 'getUserSettings',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.post('/user/settings', async function (
        req: Request<Record<string, never>, unknown, UserSettingsUpdateRequest> & { jwtToken?: string },
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('setUserSettings:start', { body: req.body });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                platformName = unAuthData?.platform;
                if (!platformName) {
                    tracer?.trace('setUserSettings:unknownPlatform', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Unknown platform'));
                    return;
                }
                const user = await UserModel.findByPk(unAuthData?.id);
                if (!user) {
                    tracer?.trace('setUserSettings:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                const { userSettings } = await userCore.updateUserSettings({ user, userSettings: req.body.userSettings, settingKeysToRemove: req.body.settingKeysToRemove || [], platformName });
                const response = { userSettings } satisfies UserSettingsEnvelope;
                res.status(200).send(wrapDebugResponse(tracer, response));
                success = true;
            }
            else {
                tracer?.trace('setUserSettings:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Set user settings failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('setUserSettings:error', e, { platform: platformName });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Set user settings',
            interfaceName: 'setUserSettings',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.get('/hostname', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('hostname:start', { query: req.query });
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                const user = await UserModel.findByPk(unAuthData?.id);
                if (!user) {
                    tracer?.trace('hostname:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                res.status(200).send(wrapDebugResponse(tracer, user.hostname));
            }
            else {
                tracer?.trace('hostname:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
            }
        }
        catch (e) {
            logger.error('Get hostname failed', { stack: e.stack });
            tracer?.traceError('hostname:error', e);
            res.status(500).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
        }
    })
    router.get('/oauth-callback', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('oauth-callback:start', { hasCallbackUri: !!req.query.callbackUri });
        let platformName = null;
        let success = false;
        let claimedSessionId: string | undefined;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            if (!req.query?.callbackUri || req.query.callbackUri === 'undefined') {
                // case: from mcp
                if (req.query.code) {
                    // eslint-disable-next-line no-param-reassign
                    req.query.callbackUri = `${process.env.APP_SERVER}/oauth-callback?code=${req.query.code}`;
                }
                else {
                    tracer?.trace('oauth-callback:missingCallbackUri', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Missing callbackUri'));
                    return;
                }
            }
            const state = new URL(req.query.callbackUri).searchParams.get('state') ?? req.query.state;
            const stateParams = new URLSearchParams(state ? decodeURIComponent(state) : '');
            platformName = stateParams.get('platform');
            // backward compatibility
            if (!platformName) {
                platformName = req.query.callbackUri?.split('platform=')[1] ?? state.split('platform=')[1];
            }
            // Extract mcp auth sessionId if present
            const sessionId = stateParams?.get('sessionId');
            const isFromMCP = !!sessionId;
            const hostname = req.query.hostname ?? stateParams.get('hostname');
            const tokenUrl = req.query.tokenUrl;
            if (!platformName) {
                tracer?.trace('oauth-callback:missingPlatformName', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Missing platform name'));
                return;
            }
            let verifiedRcAccountId: string | undefined;
            let verifiedRcExtensionId: string | undefined;
            if (sessionId) {
                const session = await claimAuthSession(sessionId, platformName, {
                    rcAccountId: req.query.rcAccountId,
                    rcExtensionId: req.query.rcExtensionId
                });
                if (!session) {
                    res.status(403).send(wrapDebugResponse(tracer, 'Invalid or expired OAuth session'));
                    return;
                }
                claimedSessionId = sessionId;
                verifiedRcAccountId = session.rcAccountId;
                verifiedRcExtensionId = session.rcExtensionId;
            } else {
                const rcAccessToken = normalizeTokenValue(req.get('X-RC-Access-Token'));
                if (rcAccessToken) {
                    try {
                        const identity = await adminCore.validateRcUserToken({ rcAccessToken });
                        if (!identity.rcAccountId || !identity.rcExtensionId) {
                            throw new Error('RingCentral identity is incomplete');
                        }
                        verifiedRcAccountId = identity.rcAccountId;
                        verifiedRcExtensionId = identity.rcExtensionId;
                    } catch {
                        res.status(401).send(wrapDebugResponse(tracer, 'Invalid RingCentral access token'));
                        return;
                    }
                    if ((req.query.rcAccountId !== undefined && req.query.rcAccountId !== verifiedRcAccountId)
                        || (req.query.rcExtensionId !== undefined && req.query.rcExtensionId !== verifiedRcExtensionId)) {
                        res.status(403).send(wrapDebugResponse(tracer, 'RingCentral account or extension does not match'));
                        return;
                    }
                }
            }
            const hasAuthCodeInCallbackUri = req.query.callbackUri.includes('code=');
            if (!hasAuthCodeInCallbackUri) {
                // eslint-disable-next-line no-param-reassign
                req.query.callbackUri = `${req.query.callbackUri}&code=${req.query.code}`;
            }
            const { userInfo, returnMessage } = await authCore.onOAuthCallback({
                platform: platformName,
                hostname,
                tokenUrl,
                query: { ...req.query, rcAccountId: verifiedRcAccountId, rcExtensionId: verifiedRcExtensionId },
                proxyId: req.query.proxyId,
                verifiedRcAccountId,
                hashedRcExtensionId: !isFromMCP && verifiedRcExtensionId
                    ? util.getHashValue(verifiedRcExtensionId, process.env.HASH_KEY) : undefined,
                isFromMCP
            });
            if (userInfo) {
                const jwtToken = jwt.generateJwt({
                    id: userInfo.id.toString(),
                    platform: platformName
                });
                // Store in session if sessionId exists (MCP flow)
                if (claimedSessionId) {
                    await updateAuthSession(claimedSessionId, {
                        status: 'completed',
                        jwtToken,
                        userInfo: {
                            id: userInfo.id,
                            name: userInfo.name
                        }
                    });
                    res.status(200).send("Authentication successful. Please go back to AI Agent and confirm it.");
                    success = true;
                }
                else {
                    res.status(200).json(wrapDebugResponse(tracer, {
                        successful: true,
                        jwtToken,
                        name: userInfo.name,
                        returnMessage
                    }));
                    success = true;
                }
            }
            else {
                res.status(200).send(wrapDebugResponse(tracer, {
                    successful: false,
                    returnMessage
                }));
                if (claimedSessionId) {
                    await updateAuthSession(claimedSessionId, {
                        status: 'failed',
                        errorMessage: returnMessage?.message || 'Authentication failed'
                    });
                }
            }
        }
        catch (e) {
            logger.error('OAuth callback failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('oauth-callback:error', e, { platform: platformName });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            if (claimedSessionId) {
                await updateAuthSession(claimedSessionId, {
                    status: 'failed',
                    errorMessage: getErrorResponse(e).toString()
                });
            }

            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'OAuth Callback',
            interfaceName: 'onOAuthCallback',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.post('/apiKeyLogin', async function (
        req: Request<Record<string, never>, unknown, ApiKeyLoginRequest>,
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('apiKeyLogin:start', {
            body: {
                platform: req.body?.platform,
                hostname: req.body?.hostname,
                proxyId: req.body?.proxyId,
                hasAdditionalInfo: !!req.body?.additionalInfo
            }
        });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const platform = req.body.platform;
            platformName = platform;
            const apiKey = req.body.apiKey;
            const hostname = req.body.hostname;
            const proxyId = req.body.proxyId;
            const additionalInfo = req.body.additionalInfo;
            const rcAccessToken = getRcAccessTokenFromRequest(req);
            const connectorId = req.body.connectorId;
            const devRcAccountId = req.body.devRcAccountId;
            const isPrivate = !!req.body.isPrivate;
            if (!platform) {
                tracer?.trace('apiKeyLogin:missingPlatform', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Missing platform name'));
                return;
            }
            let rcAccountId = null;
            let rcExtensionId = null;
            if (rcAccessToken) {
                const rcUserTokenResult = await adminCore.validateRcUserToken({ rcAccessToken });
                rcAccountId = rcUserTokenResult.rcAccountId;
                rcExtensionId = rcUserTokenResult.rcExtensionId;
            }
            const { userInfo, returnMessage } = await authCore.onApiKeyLogin({
                platform,
                hostname,
                apiKey,
                proxyId,
                rcAccountId,
                rcExtensionId,
                devRcAccountId,
                connectorId,
                isPrivate,
                hashedRcExtensionId: hashedExtensionId,
                additionalInfo
            });
            if (userInfo) {
                const jwtToken = jwt.generateJwt({
                    id: userInfo.id.toString(),
                    platform: platform
                });
                const response = {
                    jwtToken,
                    name: userInfo.name,
                    returnMessage,
                } satisfies ApiKeyLoginResponse;
                res.status(200).send(wrapDebugResponse(tracer, response));
                success = true;
            }
            else {
                res.status(400).send(wrapDebugResponse(tracer, { returnMessage }));
                success = false;
            }
        }
        catch (e) {
            logger.error('API key login failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('apiKeyLogin:error', e, { platform: platformName });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'API Key Login',
            interfaceName: 'onApiKeyLogin',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    })
    router.post('/unAuthorize', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('unAuthorize:start', { query: req.query });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                platformName = unAuthData?.platform ?? 'Unknown';
                const userToLogout = await UserModel.findByPk(unAuthData?.id);
                if (!userToLogout) {
                    tracer?.trace('unAuthorize:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                const platformModule = connectorRegistry.getConnector(unAuthData?.platform ?? 'Unknown');
                const { returnMessage } = await platformModule.unAuthorize({ user: userToLogout });
                res.status(200).send(wrapDebugResponse(tracer, returnMessage));
                success = true;
            }
            else {
                tracer?.trace('unAuthorize:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Unauthorize failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('unAuthorize:error', e, { platform: platformName });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Unauthorize',
            interfaceName: 'unAuthorize',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.get('/userInfoHash', async function (
        req: Request<Record<string, never>, unknown, never, { extensionId?: string; accountId?: string }>,
        res: Response,
    ) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        try {
            tracer?.trace('userInfoHash:start', { query: req.query });
            const extensionId = util.getHashValue(req.query.extensionId, process.env.HASH_KEY);
            const accountId = util.getHashValue(req.query.accountId, process.env.HASH_KEY);
            const response = { extensionId, accountId } satisfies UserInfoHashResponse;
            res.status(200).send(wrapDebugResponse(tracer, response));
        }
        catch (e) {
            logger.error('Get user info hash failed', { stack: e.stack });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('userInfoHash:error', e);
        }
    })
    router.get('/contact', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('findContact:start', { query: req.query });

        let platformName = null;
        let success = false;
        let resultCount = 0;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                tracer?.trace('findContact:jwtDecoded', { decodedToken });
                if (!decodedToken) {
                    tracer?.trace('findContact:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, returnMessage, contact, extraDataTracking, isRevokeUserSession, errorCode } = await contactCore.findContact({
                    platform,
                    userId,
                    phoneNumber: req.query.phoneNumber.replace(' ', '+'),
                    overridingFormat: req.query.overridingFormat,
                    isExtension: req.query?.isExtension ?? false,
                    tracer,
                    isForceRefreshAccountData: req.query?.isForceRefreshAccountData === 'true'
                });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    tracer?.trace('findContact:result', { successful, returnMessage, contact, errorCode });
                    res.status(200).json(wrapDebugResponse(tracer, {
                        successful,
                        returnMessage,
                        contact,
                        ...(errorCode ? { errorCode } : {})
                    }));
                    if (successful) {
                        const nonNewContact = contact?.filter(c => !c.isNewContact) ?? [];
                        resultCount = nonNewContact.length;
                    }
                    success = successful;
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                }
            }
            else {
                tracer?.trace('findContact:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Find contact failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('findContact:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Find contact',
            interfaceName: 'findContact',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                resultCount,
                ...extraData
            },
            eventAddedVia
        });
    });
    router.get('/accountData', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getAccountData:start', { query: req.query });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('getAccountData:invalidToken', {});
                    res.status(400).send(tracer ? tracer.wrapResponse('Please go to Settings and authorize CRM platform') : 'Please go to Settings and authorize CRM platform');
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const keys = (req.query.keys ?? '').split(',').map(k => k.trim()).filter(k => k !== '');
                if (keys.length === 0) {
                    res.status(400).send(tracer ? tracer.wrapResponse('Missing keys') : 'Missing keys');
                    return;
                }
                const { successful, returnMessage, data, isBadRequest, isRevokeUserSession } = await accountDataCore.getAccountDataByKeys({
                    platform,
                    userId,
                    keys,
                    forceRefresh: req.query?.forceRefresh === 'true',
                    tracer
                });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else if (isBadRequest) {
                    res.status(400).send(tracer ? tracer.wrapResponse({ successful, returnMessage }) : { successful, returnMessage });
                    success = false;
                }
                else {
                    res.status(200).send(tracer ? tracer.wrapResponse({ successful, returnMessage, data }) : { successful, returnMessage, data });
                    success = successful;
                }
            }
            else {
                tracer?.trace('getAccountData:noToken', {});
                res.status(400).send(tracer ? tracer.wrapResponse('Please go to Settings and authorize CRM platform') : 'Please go to Settings and authorize CRM platform');
                success = false;
            }
        }
        catch (e) {
            logger.error('Get account data failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('getAccountData:error', e, { platform: platformName });
            res.status(400).send(tracer ? tracer.wrapResponse({ error: e.message || e }) : { error: e.message || e });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get account data',
            interfaceName: 'getAccountData',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.post('/contact', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('createContact:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('createContact:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, returnMessage, contact, extraDataTracking, isRevokeUserSession } = await contactCore.createContact({ platform, userId, phoneNumber: req.body.phoneNumber, newContactName: req.body.newContactName, newContactType: req.body.newContactType, additionalSubmission: req.body.additionalSubmission });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    res.status(200).send(wrapDebugResponse(tracer, { successful, returnMessage, contact }));
                    success = true;
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                }
            }
            else {
                tracer?.trace('createContact:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Create contact failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('createContact:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Create contact',
            interfaceName: 'createContact',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });

    router.get('/appointments', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('listAppointments:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('listAppointments:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
                const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined;
                let range: AppointmentRange | undefined;
                if (startDate !== undefined || endDate !== undefined) {
                    const parsedRange = AppointmentRangeSchema.safeParse({ startDate, endDate });
                    if (!parsedRange.success) {
                        res.status(400).send(wrapDebugResponse(tracer, {
                            error: 'Invalid appointment date range',
                            details: parsedRange.error.issues.map(({ path, message }) => ({ path, message }))
                        }));
                        return;
                    }
                    range = parsedRange.data;
                }
                const appointmentResult = await appointmentCore.listAppointments({ platform, userId, range });
                const { successful, returnMessage, extraDataTracking, isRevokeUserSession } = appointmentResult;
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    const response: AppointmentListResponse = successful
                        ? { successful: true, appointments: appointmentResult.appointments }
                        : { successful: false, returnMessage };
                    const validatedResponse = AppointmentListResponseSchema.parse(response);
                    res.status(200).send(wrapDebugResponse(tracer, validatedResponse));
                    success = true;
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    extraData.range = range;
                    extraData.resultCount = successful ? appointmentResult.appointments.length : 0;
                }
            }
            else {
                tracer?.trace('listAppointments:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('List appointments failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('listAppointments:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'List appointments',
            interfaceName: 'listAppointments',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });

    router.post('/appointments', async function (
        req: Request<Record<string, never>, unknown, unknown> & { jwtToken?: string },
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('createAppointment:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('createAppointment:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const parsedRequest = AppointmentCreateRequestSchema.safeParse(req.body);
                if (!parsedRequest.success) {
                    res.status(400).send(wrapDebugResponse(tracer, {
                        error: 'Invalid appointment create request',
                        details: parsedRequest.error.issues.map(({ path, message }) => ({ path, message }))
                    }));
                    return;
                }
                const payload = 'payload' in parsedRequest.data
                    ? parsedRequest.data.payload
                    : parsedRequest.data;
                const appointmentResult = await appointmentCore.createAppointment({ platform, userId, payload });
                const { successful, returnMessage, extraDataTracking, isRevokeUserSession } = appointmentResult;
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response: AppointmentCreateResponse = successful
                        ? {
                            successful: true,
                            appointmentId: appointmentResult.appointmentId,
                            ...('appointment' in appointmentResult && appointmentResult.appointment
                                ? { appointment: appointmentResult.appointment }
                                : {}),
                            ...(returnMessage ? { returnMessage } : {})
                        }
                        : { successful: false, returnMessage };
                    const validatedResponse = AppointmentCreateResponseSchema.parse(response);
                    res.status(200).send(wrapDebugResponse(tracer, validatedResponse));
                    success = true;
                }
            }
            else {
                tracer?.trace('createAppointment:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Create appointment failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('createAppointment:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Create appointment',
            interfaceName: 'createAppointment',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });

    router.patch('/appointments/:appointmentId', async function (
        req: Request<{ appointmentId: string }, unknown, unknown> & { jwtToken?: string },
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('updateAppointment:start', { query: req.query, params: req.params });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('updateAppointment:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const appointmentId = req.params.appointmentId;
                const parsedRequest = AppointmentPatchRequestSchema.safeParse(req.body);
                if (!parsedRequest.success) {
                    res.status(400).send(wrapDebugResponse(tracer, {
                        error: 'Invalid appointment patch request',
                        details: parsedRequest.error.issues.map(({ path, message }) => ({ path, message }))
                    }));
                    return;
                }
                const patchBody = 'patch' in parsedRequest.data
                    ? parsedRequest.data.patch
                    : parsedRequest.data;
                const appointmentResult = await appointmentCore.updateAppointment({ platform, userId, appointmentId, patchBody });
                const { successful, returnMessage, extraDataTracking, isRevokeUserSession } = appointmentResult;
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response: AppointmentRecordResponse = successful
                        ? {
                            successful: true,
                            appointmentId,
                            appointment: appointmentResult.appointment,
                            ...(returnMessage ? { returnMessage } : {})
                        }
                        : { successful: false, returnMessage };
                    const validatedResponse = AppointmentRecordResponseSchema.parse(response);
                    res.status(200).send(wrapDebugResponse(tracer, validatedResponse));
                    success = true;
                }
            }
            else {
                tracer?.trace('updateAppointment:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Update appointment failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('updateAppointment:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Update appointment',
            interfaceName: 'updateAppointment',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });

    router.post('/appointments/:appointmentId/status', async function (
        req: Request<{ appointmentId: string }, unknown, unknown> & { jwtToken?: string },
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('updateAppointmentStatus:start', { query: req.query, params: req.params });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('updateAppointmentStatus:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const parsedRequest = AppointmentStatusRequestSchema.safeParse(req.body);
                if (!parsedRequest.success) {
                    tracer?.trace('updateAppointmentStatus:noStatus', {});
                    res.status(400).send(wrapDebugResponse(tracer, {
                        error: 'Invalid appointment status request',
                        details: parsedRequest.error.issues.map(({ path, message }) => ({ path, message }))
                    }));
                    return;
                }
                const status = parsedRequest.data.status.toLowerCase();
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const appointmentId = req.params.appointmentId;
                const appointmentResult = await appointmentCore.updateAppointment({
                    platform,
                    userId,
                    appointmentId,
                    patchBody: { status }
                });
                const { successful, returnMessage, extraDataTracking, isRevokeUserSession } = appointmentResult;
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response: AppointmentRecordResponse = successful
                        ? {
                            successful: true,
                            appointmentId,
                            appointment: appointmentResult.appointment,
                            ...(returnMessage ? { returnMessage } : {})
                        }
                        : { successful: false, returnMessage };
                    const validatedResponse = AppointmentRecordResponseSchema.parse(response);
                    res.status(200).send(wrapDebugResponse(tracer, validatedResponse));
                    success = true;
                }
            }
            else {
                tracer?.trace('updateAppointmentStatus:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Update appointment status failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('updateAppointmentStatus:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Update appointment status',
            interfaceName: 'updateAppointmentStatus',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });

    router.get('/appointments/:appointmentId/refresh', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('refreshAppointment:start', { query: req.query, params: req.params });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('refreshAppointment:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const appointmentId = req.params.appointmentId;
                const appointmentResult = await appointmentCore.refreshAppointment({ platform, userId, appointmentId });
                const { successful, returnMessage, extraDataTracking, isRevokeUserSession } = appointmentResult;
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response: AppointmentRecordResponse = successful
                        ? {
                            successful: true,
                            appointmentId,
                            appointment: appointmentResult.appointment,
                            ...(returnMessage ? { returnMessage } : {})
                        }
                        : { successful: false, returnMessage };
                    const validatedResponse = AppointmentRecordResponseSchema.parse(response);
                    res.status(200).send(wrapDebugResponse(tracer, validatedResponse));
                    success = true;
                }
            }
            else {
                tracer?.trace('refreshAppointment:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Refresh appointment failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('refreshAppointment:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Refresh appointment',
            interfaceName: 'refreshAppointment',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });

    router.post('/appointments/:appointmentId/confirm', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('confirmAppointment:start', { query: req.query, params: req.params });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('confirmAppointment:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const appointmentId = req.params.appointmentId;
                const appointmentResult = await appointmentCore.confirmAppointment({ platform, userId, appointmentId });
                const { successful, returnMessage, extraDataTracking, isRevokeUserSession } = appointmentResult;
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response: AppointmentActionResponse = successful
                        ? {
                            successful: true,
                            appointmentId,
                            ...('appointment' in appointmentResult && appointmentResult.appointment
                                ? { appointment: appointmentResult.appointment }
                                : { returnMessage })
                        }
                        : { successful: false, returnMessage };
                    const validatedResponse = AppointmentActionResponseSchema.parse(response);
                    res.status(200).send(wrapDebugResponse(tracer, validatedResponse));
                    success = true;
                }
            }
            else {
                tracer?.trace('confirmAppointment:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Confirm appointment failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('confirmAppointment:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Confirm appointment',
            interfaceName: 'confirmAppointment',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });

    router.post('/appointments/:appointmentId/cancel', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('cancelAppointment:start', { query: req.query, params: req.params });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('cancelAppointment:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const appointmentId = req.params.appointmentId;
                const appointmentResult = await appointmentCore.cancelAppointment({ platform, userId, appointmentId });
                const { successful, returnMessage, extraDataTracking, isRevokeUserSession } = appointmentResult;
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response: AppointmentActionResponse = successful
                        ? {
                            successful: true,
                            appointmentId,
                            ...('appointment' in appointmentResult && appointmentResult.appointment
                                ? { appointment: appointmentResult.appointment }
                                : { returnMessage })
                        }
                        : { successful: false, returnMessage };
                    const validatedResponse = AppointmentActionResponseSchema.parse(response);
                    res.status(200).send(wrapDebugResponse(tracer, validatedResponse));
                    success = true;
                }
            }
            else {
                tracer?.trace('cancelAppointment:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Cancel appointment failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('cancelAppointment:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Cancel appointment',
            interfaceName: 'cancelAppointment',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });
    router.post('/callLog/cacheNote', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('saveNoteCache:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('saveNoteCache:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, returnMessage, extraDataTracking } = await logCore.saveNoteCache({ platform, userId, sessionId: req.body.sessionId, note: req.body.note });
                res.status(200).send(wrapDebugResponse(tracer, { successful, returnMessage }));
                success = true;
                if (extraDataTracking) {
                    extraData = extraDataTracking;
                }
            }
        } catch (e) {
            logger.error('Save note cache failed', { platform: platformName, stack: e.stack });
            tracer?.traceError('saveNoteCache:error', e, { platform: platformName });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Save note cache',
            interfaceName: 'saveNoteCache',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia,
            extras: {
                ...extraData
            }
        });
    })
    router.get('/callLog', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getCallLog:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('getCallLog:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, logs, returnMessage, extraDataTracking, isRevokeUserSession, errorCode } = await logCore.getCallLog({
                    userId,
                    sessionIds: req.query.sessionIds,
                    extensionNumber: req.query.extensionNumber,
                    hashedExtensionId: req.query.hashedExtensionId,
                    platform,
                    requireDetails: req.query.requireDetails === 'true'
                });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    res.status(200).json(wrapDebugResponse(tracer, {
                        successful,
                        logs,
                        returnMessage,
                        ...(errorCode ? { errorCode } : {})
                    }));
                    success = true;
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    extraData.requireDetails = req.query.requireDetails === 'true';
                }
            }
            else {
                tracer?.trace('getCallLog:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Get call log failed', { platform: platformName, stack: e.stack });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('getCallLog:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get call log',
            interfaceName: 'getCallLog',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });
    router.post('/callLog', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('createCallLog:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('createCallLog:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, logId, contactId, returnMessage, extraDataTracking, isRevokeUserSession } = await logCore.createCallLog({
                    jwtToken,
                    platform,
                    userId,
                    incomingData: req.body,
                    analyticsIdentity: { accountId: hashedAccountId, extensionId: hashedExtensionId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, eventAddedVia },
                    hashedAccountId: hashedAccountId ?? util.getHashValue(req.body.logInfo?.accountId, process.env.HASH_KEY),
                    isFromSSCL: userAgent === 'SSCL'
                });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response = { successful, logId, ...(contactId ? { contactId } : {}), returnMessage } satisfies CallLogMutationResponse;
                    res.status(200).json(wrapDebugResponse(tracer, response));
                    success = true;
                }
            }
            else {
                tracer?.trace('createCallLog:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Create call log failed', { platform: platformName, stack: e.stack });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('createCallLog:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Create call log',
            interfaceName: 'createCallLog',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });
    router.patch('/callLog', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('updateCallLog:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('updateCallLog:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, logId, updatedNote, returnMessage, extraDataTracking, isRevokeUserSession } = await logCore.updateCallLog({ jwtToken, platform, userId, incomingData: req.body, analyticsIdentity: { accountId: hashedAccountId, extensionId: hashedExtensionId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, eventAddedVia }, hashedAccountId: hashedAccountId ?? util.getHashValue(req.body.accountId, process.env.HASH_KEY), isFromSSCL: userAgent === 'SSCL' });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    res.status(200).json(wrapDebugResponse(tracer, { successful, logId, updatedNote, returnMessage }));
                    success = true;
                }
            }
            else {
                tracer?.trace('updateCallLog:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Update call log failed', { platform: platformName, stack: e.stack });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('updateCallLog:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Update call log',
            interfaceName: 'updateCallLog',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });
    router.put('/callDisposition', async function (
        req: Request<Record<string, never>, unknown, CallDispositionRequest> & { jwtToken?: string },
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('upsertCallDisposition:start', { query: req.query });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('upsertCallDisposition:invalidJwtToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Invalid JWT token'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                if (!userId) {
                    tracer?.trace('upsertCallDisposition:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { successful, returnMessage, extraDataTracking, isRevokeUserSession } = await dispositionCore.upsertCallDisposition({
                    platform,
                    userId,
                    sessionId: req.body.sessionId,
                    extensionNumber: req.body.extensionNumber,
                    hashedExtensionId: req.body.hashedExtensionId,
                    dispositions: req.body.dispositions,
                    additionalSubmission: req.body.additionalSubmission
                });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response = { successful, returnMessage } satisfies BasicMutationResponse;
                    res.status(200).json(wrapDebugResponse(tracer, response));
                    success = true;
                }
            }
            else {
                tracer?.trace('upsertCallDisposition:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Upsert call disposition failed', { platform: platformName, stack: e.stack });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('upsertCallDisposition:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Disposition call log',
            interfaceName: 'dispositionCallLog',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });
    router.post('/messageLog/match', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('matchMessageLog:start', {
            conversationId: req.body?.conversationId,
            messageIdsCount: Array.isArray(req.body?.messageIds) ? req.body.messageIds.length : undefined,
        });
        let platformName = null;
        let success = false;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('matchMessageLog:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const parsedBody = MessageLogMatchRequestSchema.safeParse(req.body ?? {});
                if (!parsedBody.success) {
                    tracer?.trace('matchMessageLog:invalidBody', { issues: parsedBody.error.issues });
                    extraData.statusCode = 400;
                    res.status(400).send(wrapDebugResponse(tracer, {
                        successful: false,
                        returnMessage: {
                            message: 'Invalid message log match request',
                            messageType: 'warning',
                        },
                    }));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { conversationId, messageIds } = parsedBody.data;
                const { successful, logs, messageLogs, returnMessage } = await logCore.getMessageLog({
                    userId,
                    platform,
                    conversationId: String(conversationId),
                    messageIds,
                });
                const response = { successful, logs, messageLogs, returnMessage } satisfies MessageLogMatchResponse;
                res.status(200).send(wrapDebugResponse(tracer, response));
                success = true;
            }
            else {
                tracer?.trace('matchMessageLog:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Match message log failed', { platform: platformName, stack: e.stack });
            extraData.statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('matchMessageLog:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Match message log',
            interfaceName: 'matchMessageLog',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                ...extraData
            },
            eventAddedVia
        });
    });
    router.post('/messageLog', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('createMessageLog:start', { query: req.query });
        let platformName = null;
        let success = false;
        let statusCode = 200;
        let extraData: any = {};
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('createMessageLog:invalidToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, returnMessage, logIds, messageLogs, extraDataTracking, isRevokeUserSession } = await logCore.createMessageLog({ platform, userId, incomingData: req.body, analyticsIdentity: { accountId: hashedAccountId, extensionId: hashedExtensionId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, eventAddedVia }, hashedAccountId: hashedAccountId ?? util.getHashValue(req.body.logInfo?.accountId, process.env.HASH_KEY) });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    if (extraDataTracking) {
                        extraData = extraDataTracking;
                    }
                    const response = { successful, returnMessage, logIds, messageLogs } satisfies MessageLogResponse;
                    res.status(200).json(wrapDebugResponse(tracer, response));
                    success = true;
                }
            }
            else {
                tracer?.trace('createMessageLog:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Create message log failed', { platform: platformName, stack: e.stack });
            statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('createMessageLog:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Create message log',
            interfaceName: 'createMessageLog',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                statusCode,
                ...extraData
            },
            eventAddedVia
        });
    });
    router.post('/calldown', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('scheduleCallDown:start', { query: req.query });
        let platformName = null;
        let success = false;
        let statusCode = 200;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (!jwtToken) {
                tracer?.trace('scheduleCallDown:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            const scheduleResult = await calldown.schedule({ jwtToken, rcAccessToken: getRcAccessTokenFromRequest(req), body: req.body });
            success = true;
            res.status(200).send(wrapDebugResponse(tracer, {
                successful: true,
                id: scheduleResult.id,
                ...(scheduleResult.returnMessage ? { returnMessage: scheduleResult.returnMessage } : {}),
            }));
        } catch (e) {
            logger.error('Schedule call down failed', { platform: platformName, stack: e.stack });
            statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('scheduleCallDown:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Schedule call down',
            interfaceName: 'scheduleCallDown',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                statusCode
            },
            eventAddedVia
        });
    });
    router.get('/calldown', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getCallDownList:start', { query: req.query });
        let platformName = null;
        let success = false;
        let statusCode = 200;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (!jwtToken) {
                tracer?.trace('getCallDownList:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            const { items } = await calldown.list({ jwtToken, status: req.query.status });
            success = true;
            res.status(200).send(wrapDebugResponse(tracer, { successful: true, items }));
        } catch (e) {
            logger.error('Get call down list failed', { platform: platformName, stack: e.stack });
            statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('getCallDownList:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get call down list',
            interfaceName: 'getCallDownList',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: { statusCode },
            eventAddedVia
        });
    });
    router.delete('/calldown/:id', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('deleteCallDownItem:start', { query: req.query });
        let platformName = null;
        let success = false;
        let statusCode = 200;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            const id = req.query.id;
            if (!jwtToken) {
                tracer?.trace('deleteCallDownItem:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            const rid = req.params.id || id;
            if (!rid) {
                tracer?.trace('deleteCallDownItem:missingId', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Missing id'));
                return;
            }
            const removeResult = await calldown.remove({ jwtToken, id: rid });
            success = true;
            res.status(200).send(wrapDebugResponse(tracer, {
                successful: true,
                ...(removeResult?.returnMessage ? { returnMessage: removeResult.returnMessage } : {}),
            }));
        } catch (e) {
            logger.error('Delete call down item failed', { platform: platformName, stack: e.stack });
            statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('deleteCallDownItem:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Delete call down item',
            interfaceName: 'deleteCallDownItem',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: { statusCode },
            eventAddedVia
        });
    });
    router.patch('/calldown/:id', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('markCallDownCalled:start', { query: req.query });
        let platformName = null;
        let success = false;
        let statusCode = 200;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (!jwtToken) {
                tracer?.trace('markCallDownCalled:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            const id = req.params.id || req.body?.id;
            if (!id) {
                tracer?.trace('markCallDownCalled:missingId', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Missing id'));
                return;
            }
            const updateResult = await calldown.update({ jwtToken, id, updateData: req.body });
            success = true;
            res.status(200).send(wrapDebugResponse(tracer, {
                successful: true,
                ...(updateResult?.returnMessage ? { returnMessage: updateResult.returnMessage } : {}),
            }));
        } catch (e) {
            logger.error('Mark call down called failed', { platform: platformName, stack: e.stack });
            statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('markCallDownCalled:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Mark call down called',
            interfaceName: 'markCallDownCalled',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: { statusCode },
            eventAddedVia
        });
    });
    router.get('/custom/contact/search', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('contactSearchByName:start', { query: req.query });
        let platformName = null;
        let success = false;
        let statusCode = 200;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('findContactWithName:invalidJwtToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Invalid JWT token'));
                    success = false;
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { successful, returnMessage, contact, isRevokeUserSession } = await contactCore.findContactWithName({ platform, userId, name: req.query.name });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    res.status(200).send(wrapDebugResponse(tracer, { successful, returnMessage, contact }));
                    success = successful;
                }
            }
            else {
                tracer?.trace('contactSearchByName:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }

        }
        catch (e) {
            logger.error('Contact search by name failed', { platform: platformName, stack: e.stack });
            statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('contactSearchByName:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Contact Search by Name',
            interfaceName: 'contactSearchByName',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                statusCode
            }
        });
    });
    router.post('/contact/widget', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getContactWidget:start', { body: req.body });
        let platformName = null;
        let success = false;
        let statusCode = 200;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (jwtToken) {
                const decodedToken = jwt.decodeJwt(jwtToken);
                if (!decodedToken) {
                    tracer?.trace('getContactWidget:invalidJwtToken', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'Invalid JWT token'));
                    success = false;
                    return;
                }
                const { id: userId, platform } = decodedToken;
                platformName = platform;
                const { phoneNumber, contacts } = req.body ?? {};
                if (!phoneNumber || !Array.isArray(contacts)) {
                    res.status(400).send(wrapDebugResponse(tracer, 'Please provide phoneNumber and contacts.'));
                    return;
                }
                const { successful, returnMessage, widgets, isRevokeUserSession } = await contactCore.getContactWidget({ platform, userId, phoneNumber, contacts });
                if (isRevokeUserSession) {
                    sendCrmSessionRevokeResponse(res, tracer, { successful, returnMessage });
                    success = false;
                }
                else {
                    res.status(200).send(wrapDebugResponse(tracer, { successful, returnMessage, widgets: widgets ?? [] }));
                    success = successful;
                }
            }
            else {
                tracer?.trace('getContactWidget:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                success = false;
            }
        }
        catch (e) {
            logger.error('Get contact widget failed', { platform: platformName, stack: e.stack });
            statusCode = e.response?.status ?? 'unknown';
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('getContactWidget:error', e, { platform: platformName });
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get contact widget',
            interfaceName: 'getContactWidget',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            extras: {
                statusCode
            }
        });
    });
    router.get('/ringcentral/admin/report', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getAdminReport:start', { query: req.query });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        const jwtToken = req.jwtToken || req.query.jwtToken;
        try {
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                const user = await UserModel.findByPk(unAuthData?.id);
                if (!user) {
                    tracer?.trace('getAdminReport:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                const rcAccessToken = normalizeTokenValue(req.get('X-RC-Access-Token'));
                if (!rcAccessToken) {
                    res.status(401).send(wrapDebugResponse(tracer, 'Missing RingCentral access token'));
                    return;
                }
                const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken });
                if (!isValidated || !rcAccountId || !user.rcAccountId || String(rcAccountId) !== String(user.rcAccountId)) {
                    res.status(403).send(wrapDebugResponse(tracer, 'Administrator access required for this account'));
                    return;
                }
                const report = await adminCore.getAdminReport({ rcAccountId: user.rcAccountId, timezone: req.query.timezone, timeFrom: req.query.timeFrom, timeTo: req.query.timeTo, groupBy: req.query.groupBy });
                res.status(200).send(wrapDebugResponse(tracer, report));
                success = true;
                return;
            }
            tracer?.trace('getAdminReport:invalidRequest', {});
            res.status(400).send(wrapDebugResponse(tracer, 'Invalid request'));
            success = false;
        }
        catch (e) {
            logger.error('Get admin report failed', { stack: e.stack });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('getAdminReport:error', e, { platform: platformName });
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get admin report',
            interfaceName: 'getAdminReport',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.get('/ringcentral/admin/userReport', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getUserReport:start', { query: req.query });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        const jwtToken = req.jwtToken || req.query.jwtToken;
        try {
            if (jwtToken) {
                const unAuthData = jwt.decodeJwt(jwtToken);
                const user = await UserModel.findByPk(unAuthData?.id);
                if (!user) {
                    tracer?.trace('getUserReport:userNotFound', {});
                    res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                    return;
                }
                const report = await adminCore.getUserReport({ rcAccountId: user.rcAccountId, rcExtensionId: req.query.rcExtensionId, timezone: req.query.timezone, timeFrom: req.query.timeFrom, timeTo: req.query.timeTo });
                res.status(200).send(wrapDebugResponse(tracer, report));
                return;
            }
            tracer?.trace('getUserReport:invalidRequest', {});
            res.status(400).send(wrapDebugResponse(tracer, 'Invalid request'));
            success = false;
        }
        catch (e) {
            logger.error('Get user report failed', { stack: e.stack });
            res.status(400).send(wrapDebugResponse(tracer, { error: getErrorResponse(e) }));
            tracer?.traceError('getUserReport:error', e, { platform: platformName });
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get user report',
            interfaceName: 'getUserReport',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });
    router.get('/ringcentral/oauth/callback', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('onRingcentralOAuthCallback:start', { query: req.query });
        const jwtToken = req.jwtToken || req.query.jwtToken;
        if (jwtToken) {
            const unAuthData = jwt.decodeJwt(jwtToken);
            const { code } = req.query;
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                tracer?.trace('onRingcentralOAuthCallback:userNotFound', {});
                res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                return;
            }
            await authCore.onRingcentralOAuthCallback({ code, rcAccountId: user.rcAccountId });
            res.status(200).send(wrapDebugResponse(tracer, { successful: true }));
            return;
        }
        tracer?.trace('onRingcentralOAuthCallback:invalidRequest', {});
        res.status(400).send(wrapDebugResponse(tracer, 'Invalid request'));
    });
    router.get('/debug/report/url', async function (
        req: Request & { jwtToken?: string },
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getErrorLogReportURL:start', { query: req.query });
        let platformName = null;
        let success = false;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        const jwtToken = req.jwtToken || req.query.jwtToken;
        if (jwtToken) {
            const unAuthData = jwt.decodeJwt(jwtToken);
            try {
                const uploadUrl = await s3ErrorLogReport.getUploadUrl({ userId: unAuthData?.id, platform: unAuthData?.platform });
                const response = { presignedUrl: uploadUrl } satisfies DebugReportUrlResponse;
                res.status(200).json(wrapDebugResponse(tracer, response));
                success = true;
            } catch (error) {
                logger.error('Error report storage is unavailable', { stack: error.stack });
                res.status(503).json(wrapDebugResponse(tracer, { successful: false, message: 'Error report storage is unavailable' }));
            }
        }
        else {
            tracer?.trace('getErrorLogReportURL:invalidRequest', {});
            res.status(400).send(wrapDebugResponse(tracer, 'Invalid request'));
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Get error log report URL',
            interfaceName: 'getErrorLogReportURL',
            connectorName: platformName,
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia
        });
    });

    router.post('/plugin/async-callback/:taskId', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('pluginAsyncCallback:start', { taskId: req.params.taskId, body: req.body });
        try {
            const result = await logCore.handleAsyncPluginCallback({
                taskId: req.params.taskId,
                body: req.body || {},
            });
            res.status(result.statusCode).send(wrapDebugResponse(tracer, result.body));
        }
        catch (e) {
            logger.error('Plugin async callback failed', { taskId: req.params.taskId, stack: e.stack });
            tracer?.traceError('pluginAsyncCallback:error', e);
            res.status(500).send(wrapDebugResponse(tracer, { successful: false, message: getErrorResponse(e) }));
        }
    });

    router.post('/plugin/register', async function (
        req: Request<Record<string, never>, unknown, PluginRegisterRequest>,
        res: Response,
    ) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('pluginRegister:start', { body: req.body });
        let success = false;
        let pluginMetadata = {};
        let trackingErrorCode;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const { pluginId, pluginAccess, pluginName, ownerRcAccountId } = req.body || {};
            const rcAccessToken = getRcAccessTokenFromRequest(req);
            if (!pluginId) {
                res.status(400).send(wrapDebugResponse(tracer, { successful: false, returnMessage: 'pluginId is required' }));
                return;
            }
            if (!rcAccessToken) {
                res.status(400).send(wrapDebugResponse(tracer, { successful: false, returnMessage: 'Missing RingCentral access token' }));
                return;
            }
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken });
            if (!isValidated || !rcAccountId) {
                res.status(403).send(wrapDebugResponse(tracer, { successful: false, returnMessage: 'Admin validation failed' }));
                return;
            }

            const registration = await pluginCore.registerPluginAccount({
                pluginId,
                rcAccessToken,
                rcAccountId: String(rcAccountId),
                ownerRcAccountId: ownerRcAccountId?.toString(),
                pluginAccess,
                pluginName,
            });
            pluginMetadata = registration?.analyticsMetadata ?? { pluginAccess };
            const response = { successful: true } satisfies PluginMutationResponse;
            res.status(200).send(wrapDebugResponse(tracer, response));
            success = true;
        } catch (e) {
            trackingErrorCode = pluginErrorCode(e);
            logger.error('Plugin register failed', { stack: e.stack });
            res.status(400).send(wrapDebugResponse(tracer, { successful: false, returnMessage: getErrorResponse(e) }));
            tracer?.traceError('pluginRegister:error', e);
            success = false;
        }

        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Plugin Register',
            interfaceName: 'pluginRegister',
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia,
            extras: { pluginId: req.body?.pluginId, ...pluginMetadata, ...(trackingErrorCode ? { errorCode: trackingErrorCode } : {}) }
        });
    });

    router.delete('/plugin/unregister', async function (req, res) {
        const requestStartTime = new Date().getTime();
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('pluginUnregister:start', { query: req.query });
        let success = false;
        let pluginMetadata = {};
        let trackingErrorCode;
        const { hashedExtensionId, hashedAccountId, rcAccountIdRaw, rcExtensionIdRaw, userAgent, ip, author, eventAddedVia } = getAnalyticsVariablesInReqHeaders({ headers: req.headers })
        try {
            const { pluginId, pluginName } = req.query || {};
            const rcAccessToken = getRcAccessTokenFromRequest(req);
            if (!pluginId) {
                res.status(400).send(wrapDebugResponse(tracer, { successful: false, returnMessage: 'pluginId is required' }));
                return;
            }
            if (!rcAccessToken) {
                res.status(400).send(wrapDebugResponse(tracer, { successful: false, returnMessage: 'Missing RingCentral access token' }));
                return;
            }
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken });
            if (!isValidated || !rcAccountId) {
                res.status(403).send(wrapDebugResponse(tracer, { successful: false, returnMessage: 'Admin validation failed' }));
                return;
            }

            pluginMetadata = await pluginCore.unregisterPluginAccount({
                pluginId,
                rcAccountId: String(rcAccountId),
                pluginName,
            });
            res.status(200).send(wrapDebugResponse(tracer, { successful: true }));
            success = true;
        } catch (e) {
            trackingErrorCode = pluginErrorCode(e);
            logger.error('Plugin unregister failed', { stack: e.stack });
            res.status(400).send(wrapDebugResponse(tracer, { successful: false, returnMessage: getErrorResponse(e) }));
            tracer?.traceError('pluginUnregister:error', e);
            success = false;
        }
        const requestEndTime = new Date().getTime();
        analytics.track({
            eventName: 'Plugin Unregister',
            interfaceName: 'pluginUnregister',
            accountId: hashedAccountId,
            extensionId: hashedExtensionId,
            rcAccountIdRaw,
            rcExtensionIdRaw,
            success,
            requestDuration: (requestEndTime - requestStartTime) / 1000,
            userAgent,
            ip,
            author,
            eventAddedVia,
            extras: { pluginId: req.query?.pluginId, ...pluginMetadata, ...(trackingErrorCode ? { errorCode: trackingErrorCode } : {}) }
        });
    });

    router.get('/plugin/licenseStatus', async function (req, res) {
        const tracer = req.headers['is-debug'] === 'true' ? DebugTracer.fromRequest(req) : null;
        tracer?.trace('getPluginLicenseStatus:start', { query: req.query });
        try {
            const jwtToken = req.jwtToken || req.query.jwtToken;
            if (!jwtToken) {
                tracer?.trace('getPluginLicenseStatus:noToken', {});
                res.status(400).send(wrapDebugResponse(tracer, 'Please go to Settings and authorize CRM platform'));
                return;
            }
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                tracer?.trace('getPluginLicenseStatus:userNotFound', {});
                res.status(400).send(wrapDebugResponse(tracer, 'User not found'));
                return;
            }
            const { rcAccountId, pluginId } = req.query;
            if (!rcAccountId || !pluginId) {
                res.status(400).send(wrapDebugResponse(tracer, 'rcAccountId and pluginId are required'));
                return;
            }
            const licenseStatus = await pluginCore.getPluginLicenseStatus({ rcAccountId, pluginId });
            res.status(200).send(wrapDebugResponse(tracer, licenseStatus));
        }
        catch (e) {
            logger.error('Get plugin license status failed', { stack: e.stack });
            res.status(200).send(wrapDebugResponse(tracer, { licenseStatus: false, licenseStatusDescription: getErrorResponse(e) }));
            tracer?.traceError('getPluginLicenseStatus:error', e);
        }
    });

    if (process.env.IS_PROD === 'false') {
        router.post('/registerMockUser', async function (req, res) {
            const secretKey = req.query.secretKey;
            if (secretKey === process.env.APP_SERVER_SECRET_KEY) {
                const mockUser = await mock.createUser({ userName: req.body.userName });
                res.status(200).send(mockUser ? 'Mock user registered' : 'Mock user already existed');
            }
            else {
                res.status(403).send('Unauthorized');
            }
        });
        router.delete('/deleteMockUser', async function (req, res) {
            const secretKey = req.query.secretKey;
            if (secretKey === process.env.APP_SERVER_SECRET_KEY) {
                const foundAndDeleted = await mock.deleteUser({ userName: req.query.userName });
                res.status(200).send(foundAndDeleted ? 'Mock user deleted' : 'Mock user not found');
            }
            else {
                res.status(403).send('Unauthorized');
            }
        });
        router.get('/mockCallLog', async function (req, res) {
            const secretKey = req.query.secretKey;
            if (secretKey === process.env.APP_SERVER_SECRET_KEY) {
                const callLogs = await mock.getCallLog({ sessionIds: req.query.sessionIds, extensionNumber: req.query.extensionNumber, hashedExtensionId: req.query.hashedExtensionId });
                res.status(200).send(callLogs);
            }
            else {
                res.status(403).send('Unauthorized');
            }
        });
        router.post('/mockCallLog', async function (req, res) {
            const secretKey = req.query.secretKey;
            if (secretKey === process.env.APP_SERVER_SECRET_KEY) {
                await mock.createCallLog({ sessionId: req.body.sessionId, extensionNumber: req.body.extensionNumber, hashedExtensionId: req.body.hashedExtensionId });
                res.status(200).send('Mock call log created');
            }
            else {
                res.status(403).send('Unauthorized');
            }
        });
        router.delete('/mockCallLog', async function (req, res) {
            const secretKey = req.query.secretKey;
            if (secretKey === process.env.APP_SERVER_SECRET_KEY) {
                await mock.cleanUpMockLogs();
                res.status(200).send('Mock call logs cleaned up');
            }
            else {
                res.status(403).send('Unauthorized');
            }
        });
    }
    // For chatGPT verification
    router.get('/.well-known/openai-apps-challenge', (req, res) => {
        res.send(process.env.CHATGPT_VERIFICATION_CODE);
    });

    // --- METADATA ENDPOINT 1: Resource Metadata ---
    // Tells the client "I am protected" and "Here is who protects me"
    router.get('/.well-known/oauth-protected-resource', (req, res) => {
        res.json({
            resource: process.env.APP_SERVER,
            // CHANGE THIS: Point to your own server so the client fetches YOUR metadata next
            authorization_servers: [process.env.APP_SERVER],
            scopes_supported: ["ReadAccounts"]
        });
    });

    // --- METADATA ENDPOINT 2: Auth Server Metadata ---
    // Usually, you can redirect to your provider's configuration.
    // If your provider supports OIDC discovery, this is often sufficient.
    router.get('/.well-known/oauth-authorization-server', (req, res) => {
        res.json({
            issuer: process.env.APP_SERVER,
            registration_endpoint: `${process.env.APP_SERVER}/oauth/register`,

            // Keep the shim so unsupported metadata params are stripped before RingCentral.
            authorization_endpoint: `${process.env.APP_SERVER}/oauth/authorize_shim`,

            // MCP clients exchange the authorization code with RingCentral directly using PKCE.
            token_endpoint: `${process.env.RINGCENTRAL_SERVER}/restapi/oauth/token`,
            token_endpoint_auth_methods_supported: ["none"],
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"]
        });
    });

    router.get('/oauth/authorize_shim', (req, res) => {
        const mcpClientId = process.env.RINGCENTRAL_MCP_CLIENT_ID;
        if (!mcpClientId) {
            return res.status(500).send('RINGCENTRAL_MCP_CLIENT_ID is not configured');
        }

        const {
            response_type,
            client_id,
            redirect_uri,
            state,
            scope,
            code_challenge,
            code_challenge_method,
        } = req.query;
        const requestedClientId = getFirstQueryValue(client_id);
        const requestedCodeChallenge = getFirstQueryValue(code_challenge);
        const requestedCodeChallengeMethod = getFirstQueryValue(code_challenge_method);
        if (requestedClientId && requestedClientId !== mcpClientId) {
            return res.status(400).send(buildMcpOAuthError({
                error: 'mcp_oauth_client_mismatch',
                message: MCP_OAUTH_STALE_CLIENT_MESSAGE,
            }));
        }
        if (!getFirstQueryValue(response_type) || !getFirstQueryValue(redirect_uri)) {
            return res.status(400).send('Missing OAuth authorization parameters');
        }
        if (!requestedCodeChallenge || requestedCodeChallengeMethod !== 'S256') {
            return res.status(400).send('PKCE S256 code_challenge is required');
        }

        const params = new URLSearchParams();
        appendOAuthQueryParam(params, 'response_type', response_type);
        params.set('client_id', mcpClientId);
        appendOAuthQueryParam(params, 'redirect_uri', redirect_uri);
        appendOAuthQueryParam(params, 'state', state);
        appendOAuthQueryParam(params, 'scope', scope);
        appendOAuthQueryParam(params, 'code_challenge', code_challenge);
        appendOAuthQueryParam(params, 'code_challenge_method', code_challenge_method);

        const rcUrl = `${process.env.RINGCENTRAL_SERVER}/restapi/oauth/authorize?${params.toString()}`;

        console.log("Proxying OAuth request to:", rcUrl); // Helpful for debugging
        res.redirect(rcUrl);
    });

    router.post('/oauth/register', (req, res) => {
        const mcpClientId = process.env.RINGCENTRAL_MCP_CLIENT_ID;
        if (!mcpClientId) {
            return res.status(500).send('RINGCENTRAL_MCP_CLIENT_ID is not configured');
        }

        // Dynamic registration for MCP public clients. No client secret is issued.
        res.json({
            client_id: mcpClientId,
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code']
        });
    });

    router.use('/mcp', (req, res, next) => {
        // Widget tool calls are unauthenticated — they come from the iframe
        // which has no access to the RC bearer token.
        if (req.path === '/widget-tool-call') {
            return next();
        }

        const authHeader = req.headers.authorization;
        const token = authHeader?.split(' ')[1]; // Remove "Bearer "
        // Allow GET and OPTIONS (CORS preflight) to pass freely.
        if (req.method === 'GET' || req.method === 'OPTIONS') {
            return next();
        }
        // Allow MCP discovery/handshake methods — these carry no user data and must be
        // reachable without auth so the ChatGPT developer portal can scan tools.
        const mcpMethod = req.body?.method;
        const UNAUTHENTICATED_MCP_METHODS = new Set([
            'initialize',
            'tools/list',
            'ping',
            'notifications/initialized',
            'notifications/cancelled',
        ]);
        if (mcpMethod && UNAUTHENTICATED_MCP_METHODS.has(mcpMethod)) {
            return next();
        }
        // SCENARIO 1: No Token provided. Kick off the OAuth flow.
        if (!token) {
            res.setHeader('WWW-Authenticate', getMcpOAuthChallengeHeader({
                appServer: process.env.APP_SERVER,
                errorDescription: MCP_OAUTH_REQUIRED_MESSAGE,
            }));
            return res.status(401).json(buildMcpOAuthError({
                message: MCP_OAUTH_REQUIRED_MESSAGE,
            }));
        }

        // SCENARIO 2: Token provided. Verify it.
        try {
            next();
        } catch {
            res.setHeader('WWW-Authenticate', getMcpOAuthChallengeHeader({
                appServer: process.env.APP_SERVER,
            }));
            return res.status(401).json(buildMcpOAuthError());
        }
    });
    // Handle OPTIONS for CORS preflight
    router.options('/mcp', (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.status(200).end();
    });

    // Dedicated endpoint for all MCP traffic
    router.post('/mcp', async (req, res) => {
        // Set CORS headers
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', 'application/json');

        await mcpHandler.handleMcpRequest(req, res);
    });

    // Lightweight endpoint for widget tool calls (bypasses MCP protocol)
    router.options('/mcp/widget-tool-call', (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-App-Connect-Widget-Token');
        res.status(200).end();
    });
    router.post('/mcp/widget-tool-call', async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', 'application/json');
        await mcpHandler.handleWidgetToolCall(req, res);
    });

    return router;
}

// Create middleware for core functionality
function createCoreMiddleware() {
    return [
        bodyParser.json(),
        bodyParser.xml({
            limit: '50mb',
            xmlParseOptions: {
                explicitArray: false,
                normalize: true,
                normalizeTags: false,
                trim: true
            }
        }),
        cors({
            methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
            exposedHeaders: ['x-refreshed-jwt-token']
        })
    ];
}

// Initialize the database and schedule the call-log migration off the readiness path.
async function initializeCoreDatabase() {
    await initDB();
    if (!process.env.DISABLE_SYNC_DB_TABLE) {
        runCallLogsSchemaMigration(sequelize, logger);
    }
}

async function initializeCore(options: any = {}) {
    assertTokenEncryptionKeyConfigured();
    const {
        skipDatabaseInit = false,
        skipAnalyticsInit = false,
    } = options;

    if (!skipAnalyticsInit) {
        analytics.init();
    }
    if (!skipDatabaseInit) {
        await initializeCoreDatabase();
    }
}

const INITIAL_CORE_INIT_BACKOFF_MS = 5_000;
const MAX_CORE_INIT_BACKOFF_MS = 30_000;
const TRANSIENT_DATABASE_CONNECTION_CODES = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
    '08001', '08006', '53300', '57P01', '57P02', '57P03',
]);

type DatabaseDriverError = Error & { code?: string };

function isTransientDatabaseInitError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    const sequelizeError = error as DatabaseDriverError & {
        original?: DatabaseDriverError;
        parent?: DatabaseDriverError;
    };
    const driverError = sequelizeError.original ?? sequelizeError.parent ?? sequelizeError;
    if (TRANSIENT_DATABASE_CONNECTION_CODES.has(driverError.code ?? '')
        || error.name === 'SequelizeConnectionTimedOutError'
        || error.name === 'SequelizeConnectionAcquireTimeoutError') {
        return true;
    }

    // pg can report a dropped connection without an error code.
    return error.name === 'SequelizeConnectionError'
        && (driverError.message === 'Connection terminated unexpectedly'
            || driverError.message === 'Client network socket disconnected before secure TLS connection was established');
}

function createCoreApp(options: any = {}) {
    const { skipDatabaseInit, skipAnalyticsInit } = options;
    const analyticsInit = initializeCore({ skipDatabaseInit: true, skipAnalyticsInit });
    let coreInit: Promise<void> | undefined;
    let retryAt = Infinity;
    let backoffMs = INITIAL_CORE_INIT_BACKOFF_MS;

    function waitForCore(): Promise<void> {
        if (coreInit && Date.now() < retryAt) {
            return coreInit;
        }

        // Cache the attempt while it is pending and after success. Only a transient
        // database failure sets a deadline that lets a later request replace it.
        retryAt = Infinity;
        coreInit = analyticsInit.then(async () => {
            if (skipDatabaseInit) {
                return;
            }
            try {
                await initializeCoreDatabase();
            } catch (error) {
                if (isTransientDatabaseInitError(error)) {
                    retryAt = Date.now() + backoffMs;
                    backoffMs = Math.min(backoffMs * 2, MAX_CORE_INIT_BACKOFF_MS);
                }
                throw error;
            }
        }).catch((error) => {
            logger.error('initializeCore failed (database init or analytics)', {
                message: error?.message,
                stack: error?.stack,
            });
            throw error;
        });
        return coreInit;
    }

    // Start warming eagerly. Requests observe a rejection through the shared attempt.
    void waitForCore().catch(() => {});
    const app = express();

    // Do not route requests until startup succeeds. During a retry cooldown,
    // requests observe the previous failure without starting another database attempt.
    app.use(async (_req, res, next) => {
        try {
            await waitForCore();
            next();
        } catch (e) {
            logger.error('Request rejected: core initialization failed', {
                message: e?.message,
                stack: e?.stack,
            });
            const retryAfter = Number.isFinite(retryAt)
                ? Math.max(1, Math.ceil((retryAt - Date.now()) / 1_000))
                : INITIAL_CORE_INIT_BACKOFF_MS / 1_000;
            res.status(503)
                .set('Retry-After', String(retryAfter))
                .json({ error: 'Service unavailable', detail: e?.message });
        }
    });

    // Allow bigger POST body size
    app.use(express.json({ limit: '50mb' }));
    app.use(express.urlencoded({ limit: '50mb', extended: true }));

    // Apply core middleware
    const coreMiddleware = createCoreMiddleware();
    coreMiddleware.forEach(middleware => app.use(middleware));

    // Apply core routes
    const coreRouter = createCoreRouter();
    app.use('/', coreRouter);

    return app;
}

exports.createCoreRouter = createCoreRouter;
exports.createCoreMiddleware = createCoreMiddleware;
exports.createCoreApp = createCoreApp;
exports.initializeCore = initializeCore;
exports.connectorRegistry = connectorRegistry;
exports.proxyConnector = proxyConnector;
exports.DebugTracer = DebugTracer;
exports.accountData = require('./lib/accountData');

export {};
