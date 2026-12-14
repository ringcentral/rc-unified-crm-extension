// @ts-check

const Op = /** @type {any} */ (require('sequelize')).Op;
const { CallLogModel: RawCallLogModel } = require('../models/callLogModel');
const CallLogModel = /** @type {any} */ (RawCallLogModel);
const { MessageLogModel: RawMessageLogModel } = require('../models/messageLogModel');
const MessageLogModel = /** @type {any} */ (RawMessageLogModel);
const { UserModel: RawUserModel } = require('../models/userModel');
const UserModel = /** @type {any} */ (RawUserModel);
const { CacheModel: RawCacheModel } = require('../models/cacheModel');
const CacheModel = /** @type {any} */ (RawCacheModel);
const oauth = /** @type {any} */ (require('../lib/oauth'));
const { composeCallLog: rawComposeCallLog } = require('../lib/callLogComposer');
const composeCallLog = /** @type {any} */ (rawComposeCallLog);
const { composeSharedSMSLog: rawComposeSharedSMSLog } = require('../lib/sharedSMSComposer');
const composeSharedSMSLog = /** @type {any} */ (rawComposeSharedSMSLog);
const connectorRegistry = /** @type {any} */ (require('../connector/registry'));
const { CRM_ERROR_CODE, LOG_DETAILS_FORMAT_TYPE } = require('../lib/constants');
const { NoteCache: RawNoteCache } = require('../models/dynamo/noteCacheSchema');
const NoteCache = /** @type {any} */ (RawNoteCache);
const { Connector: RawConnector } = require('../models/dynamo/connectorSchema');
const Connector = /** @type {any} */ (RawConnector);
const moment = /** @type {any} */ (require('moment'));
const { getMediaReaderLinkByPlatformMediaLink: rawGetMediaReaderLinkByPlatformMediaLink } = require('../lib/util');
const getMediaReaderLinkByPlatformMediaLink = /** @type {any} */ (rawGetMediaReaderLinkByPlatformMediaLink);
const pluginHttp = require('../lib/pluginHttp');
const logger = /** @type {any} */ (require('../lib/logger'));
const { handleApiError: rawHandleApiError, handleDatabaseError: rawHandleDatabaseError } = require('../lib/errorHandler');
const handleApiError = /** @type {any} */ (rawHandleApiError);
const handleDatabaseError = /** @type {any} */ (rawHandleDatabaseError);
const { createHash, randomUUID } = require('crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { AccountDataModel: RawAccountDataModel } = require('../models/accountDataModel');
const AccountDataModel = /** @type {any} */ (RawAccountDataModel);
const { startPluginExecution, finishPluginExecution, pluginErrorCode } = require('../lib/pluginAnalytics');
const pluginCore = /** @type {any} */ (require('./plugin'));
const {
    getCallLogExtensionNumber: rawGetCallLogExtensionNumber,
    getCallLogHashedExtensionId: rawGetCallLogHashedExtensionId,
    buildCallLogSessionWhere: rawBuildCallLogSessionWhere,
    buildCallLogIdWhere: rawBuildCallLogIdWhere,
    findMatchingCallLog: rawFindMatchingCallLog,
} = require('../lib/callLogLookup');
const buildCallLogIdWhere = /** @type {any} */ (rawBuildCallLogIdWhere);
const getCallLogExtensionNumber = /** @type {any} */ (rawGetCallLogExtensionNumber);
const getCallLogHashedExtensionId = /** @type {any} */ (rawGetCallLogHashedExtensionId);
const buildCallLogSessionWhere = /** @type {any} */ (rawBuildCallLogSessionWhere);
const findMatchingCallLog = /** @type {any} */ (rawFindMatchingCallLog);
const { SelectedMessageIdsSchema } = require('../contracts/logging');

// Placeholder `thirdPartyLogId` that claims selected messages while their CRM
// entry is being written, so a concurrent submit cannot create a second entry.
const SELECTED_MESSAGE_LOG_PENDING_ID = '__pending__';
// A claim older than this is treated as abandoned (e.g. the process died
// mid-request) and may be taken over.
const SELECTED_MESSAGE_LOG_PENDING_TTL_MS = 5 * 60 * 1000;

const CALL_LOG_CLAIM_TTL_MS = 5 * 60 * 1000;
const CALL_LOG_CLAIM_WAIT_MS = 5000;
const CALL_LOG_CLAIM_RETRY_MS = 100;

const ASYNC_PLUGIN_CACHE_KEY = 'asyncPluginTask';
const ASYNC_PLUGIN_CALLBACK_PATH = '/plugin/async-callback';
const ASYNC_PLUGIN_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function normalizeMessageIdArray(messageIds) {
    return Array.isArray(messageIds)
        ? messageIds.map(id => String(id).trim()).filter(Boolean)
        : [];
}

function mergePluginWarnings({ returnMessage, warningMessages }) {
    if (!warningMessages.length) {
        return returnMessage;
    }
    const warningMessage = warningMessages.join(' ');
    if (!returnMessage) {
        return {
            message: warningMessage,
            messageType: 'warning',
            ttl: 5000,
        };
    }
    return {
        ...returnMessage,
        message: `${returnMessage.message || ''} ${warningMessage}`.trim(),
        messageType: returnMessage.messageType === 'error' ? 'error' : 'warning',
    };
}

function getAsyncPluginCallbackUrl(taskId) {
    const appServer = (process.env.APP_SERVER || process.env.OVERRIDE_APP_SERVER || '').replace(/\/+$/, '');
    return `${appServer}${ASYNC_PLUGIN_CALLBACK_PATH}/${taskId}`;
}

function getAsyncPluginRequestData({ operation, incomingData }) {
    if (operation === 'updateCallLog') {
        return { logInfo: incomingData };
    }
    return incomingData;
}

function buildAsyncPluginTaskData({ taskId, callbackUrl, pluginId, platform, operation, user, incomingData, existingCallLog, hashedAccountId, isFromSSCL }) {
    const logInfo = incomingData?.logInfo ?? incomingData ?? {};
    return {
        type: ASYNC_PLUGIN_CACHE_KEY,
        asyncTaskId: taskId,
        callbackUrl,
        pluginId,
        platform,
        logType: 'call',
        operation,
        userId: user.id,
        rcAccountId: user.rcAccountId,
        sessionId: logInfo.sessionId ?? incomingData?.sessionId,
        extensionNumber: getCallLogExtensionNumber(incomingData),
        hashedExtensionId: getCallLogHashedExtensionId(incomingData),
        callLogId: existingCallLog?.id ?? logInfo.telephonySessionId ?? logInfo.id,
        thirdPartyLogId: existingCallLog?.thirdPartyLogId,
        contactId: existingCallLog?.contactId ?? incomingData?.contactId,
        incomingData,
        hashedAccountId,
        isFromSSCL,
    };
}

function splitCallPluginsByExecutionMode(callPlugins) {
    return {
        syncCallPlugins: callPlugins.filter(plugin => !plugin.data.isAsync),
        asyncCallPlugins: callPlugins.filter(plugin => plugin.data.isAsync),
    };
}

async function runSyncCallPlugins({ syncCallPlugins, incomingData, user, platform, operation, analyticsIdentity }) {
    let processedIncomingData = incomingData;
    for (const plugin of syncCallPlugins) {
        const execution = startPluginExecution({ plugin, user, platform, logType: 'call', operation, analyticsIdentity });
        try {
            const pluginId = plugin.id;
            const pluginJwtToken = plugin.data.jwtToken;
            const pluginManifest = plugin.data;
            const pluginEndpointUrl = pluginManifest.endpointUrl;
            if (!pluginEndpointUrl) {
                throw new Error('Plugin URL is not set');
            }
            const userConfig = await pluginCore.getPluginConfigForUser({ user, pluginId });
            const processedResultResponse = await pluginHttp.post(pluginEndpointUrl, {
                data: processedIncomingData,
                config: userConfig,
                hashedExtensionId: user.hashedRcExtensionId,
            }, {
                headers: {
                    Authorization: `Bearer ${pluginJwtToken}`,
                },
            });
            const refreshedPluginJwtToken = pluginCore.getRefreshedJwtTokenFromHeaders({ headers: processedResultResponse.headers });
            if (refreshedPluginJwtToken) {
                pluginCore.persistPluginData({
                    rcAccountId: user.rcAccountId,
                    pluginId,
                    jwtToken: refreshedPluginJwtToken,
                });
            }
            processedIncomingData = processedResultResponse.data;
            finishPluginExecution(execution, 'success');
        } catch (error) {
            finishPluginExecution(execution, pluginErrorCode(error) === 'timeout' ? 'timeout' : 'failure', 'processing', pluginErrorCode(error));
            throw error;
        }
    }
    return processedIncomingData;
}

async function markAsyncPluginTaskFailed(cache, message, expectedStatus = 'processing') {
    if (!cache) {
        return;
    }
    const [changed] = await CacheModel.update({
        status: 'failed',
        data: {
            analytics: cache.data?.analytics,
            logType: cache.data?.logType,
            message,
        },
    }, { where: { id: cache.id, status: expectedStatus } });
    return changed > 0;
}

async function dispatchAsyncCallPlugin({ plugin, incomingData, user, platform, operation, existingCallLog, hashedAccountId, isFromSSCL, analyticsIdentity, logType = 'call' }) {
    const pluginId = plugin.id;
    const taskId = randomUUID();
    const callbackUrl = getAsyncPluginCallbackUrl(taskId);
    const taskData: any = buildAsyncPluginTaskData({
        taskId,
        callbackUrl,
        pluginId,
        platform,
        operation,
        user,
        incomingData,
        existingCallLog,
        hashedAccountId,
        isFromSSCL,
    });
    taskData.logType = logType;
    taskData.analytics = startPluginExecution({ plugin, user, platform, logType, operation, analyticsIdentity, executionId: taskId });
    let taskCache = null;
    try {
        taskCache = await CacheModel.create({
            id: taskId,
            status: 'pending',
            userId: user.id,
            cacheKey: `${ASYNC_PLUGIN_CACHE_KEY}-${pluginId}`,
            data: taskData,
            expiry: new Date(Date.now() + ASYNC_PLUGIN_CACHE_TTL_MS),
        });

        const pluginJwtToken = plugin.data.jwtToken;
        const pluginEndpointUrl = plugin.data.endpointUrl;
        if (!pluginEndpointUrl) {
            throw new Error('Plugin URL is not set');
        }
        if (!plugin.data.tokenSyncUrl) {
            throw new Error('Plugin token sync URL is not set');
        }
        const syncPluginTokenResponse = await pluginHttp.post(plugin.data.tokenSyncUrl, {},
            {
                headers: {
                    Authorization: `Bearer ${pluginJwtToken}`,
                },
            }
        );
        const syncedPluginJwtToken = pluginCore.getRefreshedJwtTokenFromHeaders({ headers: syncPluginTokenResponse.headers });
        const dispatch = pluginHttp.post(pluginEndpointUrl, {
            data: logType === 'call' ? getAsyncPluginRequestData({ operation, incomingData }) : { logInfo: incomingData },
            config: await pluginCore.getPluginConfigForUser({ user, pluginId }),
            asyncTaskId: taskId,
            callbackUrl,
            hashedExtensionId: user.hashedRcExtensionId,
        }, {
            headers: {
                Authorization: `Bearer ${syncedPluginJwtToken ?? pluginJwtToken}`,
            },
        });
        if (logType === 'call') {
            await dispatch;
        } else {
            // Preserve the message path's background dispatch; completion is recorded by callback.
            void dispatch.catch(async error => {
                try {
                    const changed = await markAsyncPluginTaskFailed(taskCache, error.message || 'Async plugin dispatch failed', 'pending');
                    if (changed) finishPluginExecution(taskData.analytics, 'failure', 'dispatch', pluginErrorCode(error));
                } catch {
                    logger.warn('Failed to record background plugin dispatch failure');
                }
            });
        }
        if (syncedPluginJwtToken) {
            pluginCore.persistPluginData({
                rcAccountId: user.rcAccountId,
                pluginId,
                jwtToken: syncedPluginJwtToken,
            });
        }
    }
    catch (error) {
        logger.error('Error dispatching async plugin task', {
            pluginId,
            taskId,
            stack: error.stack,
        });
        try {
            const changed = await markAsyncPluginTaskFailed(taskCache, error.message || 'Async plugin dispatch failed', 'pending');
            if (!taskCache || changed) finishPluginExecution(taskData.analytics, 'failure', 'dispatch', pluginErrorCode(error));
        }
        catch (cacheError) {
            logger.error('Error marking async plugin task failed', {
                pluginId,
                taskId,
                stack: cacheError.stack,
            });
        }
    }
}

async function dispatchAsyncCallPlugins({ asyncCallPlugins, incomingData, user, platform, operation, existingCallLog, hashedAccountId, isFromSSCL, analyticsIdentity }) {
    for (const plugin of asyncCallPlugins) {
        await dispatchAsyncCallPlugin({
            plugin,
            incomingData,
            user,
            platform,
            operation,
            existingCallLog,
            hashedAccountId,
            isFromSSCL,
            analyticsIdentity,
        });
    }
}

async function getAuthenticatedCallLogContext({ platform, userId }) {
    let user = await UserModel.findByPk(userId);
    if (!user || !user.accessToken) {
        throw new Error('User not found');
    }
    const platformModule = connectorRegistry.getConnector(platform);
    const proxyId = user.platformAdditionalInfo?.proxyId;
    let proxyConfig = null;
    if (proxyId) {
        proxyConfig = await Connector.getProxyConfig(proxyId);
    }
    const authType = await platformModule.getAuthType({ proxyId, proxyConfig });
    let authHeader = '';
    switch (authType) {
        case 'oauth': {
            const oauthApp = oauth.getOAuthApp((await platformModule.getOauthInfo({ tokenUrl: user?.platformAdditionalInfo?.tokenUrl, hostname: user?.hostname, proxyId, proxyConfig })));
            user = await oauth.checkAndRefreshAccessToken(oauthApp, user);
            if (!user) {
                throw new Error('User session expired. Please connect again.');
            }
            authHeader = `Bearer ${user.accessToken}`;
            break;
        }
        case 'apiKey': {
            const basicAuth = platformModule.getBasicAuth({ apiKey: user.accessToken });
            authHeader = `Basic ${basicAuth}`;
            break;
        }
    }
    return { user, platformModule, authHeader, proxyConfig };
}

function appendCallbackNote(existingNote, callbackNote) {
    return [existingNote, callbackNote].filter(note => !!note).join('\n\n');
}

function getCallbackUpdateData({ incomingData, existingCallLog, appendedNote }) {
    const logInfo = incomingData?.logInfo ?? incomingData ?? {};
    return {
        recordingLink: incomingData?.recordingLink ?? logInfo.recording?.link,
        recordingDownloadLink: incomingData?.recordingDownloadLink,
        voicemailLink: incomingData?.voicemailLink ?? logInfo.voicemail?.link,
        voicemailMessageId: incomingData?.voicemailMessageId ?? logInfo.voicemail?.messageId,
        subject: incomingData?.subject ?? logInfo.customSubject,
        note: appendedNote,
        startTime: incomingData?.startTime ?? logInfo.startTime,
        duration: incomingData?.duration ?? logInfo.duration,
        result: incomingData?.result ?? logInfo.result,
        aiNote: incomingData?.aiNote,
        transcript: incomingData?.transcript,
        legs: incomingData?.legs ?? logInfo.legs ?? [],
        direction: incomingData?.direction ?? logInfo.direction,
        from: incomingData?.from ?? logInfo.from,
        to: incomingData?.to ?? logInfo.to,
        ringSenseTranscript: incomingData?.ringSenseTranscript,
        ringSenseSummary: incomingData?.ringSenseSummary,
        ringSenseAIScore: incomingData?.ringSenseAIScore,
        ringSenseBulletedSummary: incomingData?.ringSenseBulletedSummary,
        ringSenseLink: incomingData?.ringSenseLink,
        callLog: {
            sessionId: existingCallLog.sessionId,
            startTime: incomingData?.startTime ?? logInfo.startTime,
            duration: incomingData?.duration ?? logInfo.duration,
            result: incomingData?.result ?? logInfo.result,
            direction: incomingData?.direction ?? logInfo.direction,
            from: incomingData?.from ?? logInfo.from,
            to: incomingData?.to ?? logInfo.to,
            legs: incomingData?.legs ?? logInfo.legs ?? [],
        },
    };
}

async function appendAsyncPluginNoteToCallLog({ taskCache, note }) {
    const taskData = taskCache.data || {};
    const where = {
        ...buildCallLogSessionWhere({
            sessionId: taskData.sessionId,
            extensionNumber: taskData.extensionNumber,
            hashedExtensionId: taskData.hashedExtensionId,
        }),
        platform: taskData.platform,
        userId: taskData.userId,
    };
    const existingCallLog = await CallLogModel.findOne({ where });
    if (!existingCallLog) {
        throw new Error('Call log not found for async plugin task');
    }

    const {
        user,
        platformModule,
        authHeader,
        proxyConfig,
    } = await getAuthenticatedCallLogContext({
        platform: taskData.platform,
        userId: taskData.userId,
    });

    const logFormat = platformModule.getLogFormatType ? platformModule.getLogFormatType(taskData.platform, proxyConfig) : LOG_DETAILS_FORMAT_TYPE.PLAIN_TEXT;
    const getLogResult = await platformModule.getCallLog({
        user,
        telephonySessionId: existingCallLog.id,
        callLogId: existingCallLog.thirdPartyLogId,
        contactId: existingCallLog.contactId,
        authHeader,
        proxyConfig,
    });
    const existingBody = getLogResult?.callLogInfo?.fullBody || getLogResult?.callLogInfo?.note || '';
    const existingNote = getLogResult?.callLogInfo?.note || '';
    const appendedNote = appendCallbackNote(existingNote, note);
    const updateData = getCallbackUpdateData({
        incomingData: taskData.incomingData,
        existingCallLog,
        appendedNote,
    });
    const composedLogDetails = composeCallLog({
        logFormat,
        existingBody,
        callLog: updateData.callLog,
        contactInfo: null,
        user,
        note: updateData.note,
        aiNote: updateData.aiNote,
        transcript: updateData.transcript,
        recordingLink: updateData.recordingLink,
        subject: updateData.subject,
        startTime: updateData.startTime,
        duration: updateData.duration,
        result: updateData.result,
        ringSenseTranscript: updateData.ringSenseTranscript,
        ringSenseSummary: updateData.ringSenseSummary,
        ringSenseAIScore: updateData.ringSenseAIScore,
        ringSenseBulletedSummary: updateData.ringSenseBulletedSummary,
        ringSenseLink: updateData.ringSenseLink,
    });

    const updateResult = await platformModule.updateCallLog({
        user,
        existingCallLog,
        authHeader,
        recordingLink: updateData.recordingLink,
        recordingDownloadLink: updateData.recordingDownloadLink,
        subject: updateData.subject,
        note: updateData.note,
        startTime: updateData.startTime,
        duration: updateData.duration,
        result: updateData.result,
        aiNote: updateData.aiNote,
        transcript: updateData.transcript,
        legs: updateData.legs,
        ringSenseTranscript: updateData.ringSenseTranscript,
        ringSenseSummary: updateData.ringSenseSummary,
        ringSenseAIScore: updateData.ringSenseAIScore,
        ringSenseBulletedSummary: updateData.ringSenseBulletedSummary,
        ringSenseLink: updateData.ringSenseLink,
        composedLogDetails,
        existingCallLogDetails: getLogResult?.callLogInfo?.fullLogResponse,
        hashedAccountId: taskData.hashedAccountId,
        isFromSSCL: taskData.isFromSSCL,
        proxyConfig,
    });
    if (updateResult?.successful === false) throw new Error('Async plugin CRM update failed');
}

async function handleAsyncPluginCallback({ taskId, body }) {
    if (typeof body?.successful !== 'boolean') {
        return {
            statusCode: 400,
            body: { successful: false, message: 'successful is required' },
        };
    }
    const taskCache = await CacheModel.findByPk(taskId);
    if (!taskCache || !taskCache.cacheKey?.startsWith(`${ASYNC_PLUGIN_CACHE_KEY}-`)) {
        return {
            statusCode: 404,
            body: { successful: false, message: 'Async task not found' },
        };
    }
    if (['completed', 'failed', 'timed_out', 'processing'].includes(taskCache.status)) {
        return { statusCode: 200, body: { successful: true } };
    }
    const [claimed] = await CacheModel.update({ status: 'processing' }, {
        where: { id: taskId, status: 'pending' },
    });
    if (!claimed) return { statusCode: 200, body: { successful: true } };
    if (taskCache.expiry && taskCache.expiry.getTime() <= Date.now()) {
        await taskCache.update({ status: 'timed_out' });
        finishPluginExecution(taskCache.data?.analytics, 'timeout', 'callback', 'callback_timeout');
        return { statusCode: 404, body: { successful: false, message: 'Async task not found' } };
    }
    if (!body.successful) {
        const changed = await markAsyncPluginTaskFailed(taskCache, body.message || 'Async plugin callback failed');
        if (changed) finishPluginExecution(taskCache.data?.analytics, 'failure', 'processing', 'plugin_failed');
        return { statusCode: 200, body: { successful: true } };
    }
    try {
        if ((taskCache.data?.logType ?? 'call') === 'call') {
            await appendAsyncPluginNoteToCallLog({ taskCache, note: typeof body.note === 'string' ? body.note : '' });
        }
        const [completed] = await CacheModel.update({ status: 'completed', data: { analytics: taskCache.data?.analytics, logType: taskCache.data?.logType } }, { where: { id: taskId, status: 'processing' } });
        if (completed) finishPluginExecution(taskCache.data?.analytics, 'success');
        return { statusCode: 200, body: { successful: true } };
    } catch (error) {
        logger.error('Async plugin callback failed to update call log', { taskId, stack: error.stack });
        const changed = await markAsyncPluginTaskFailed(taskCache, error.message || 'Async plugin callback failed');
        if (changed) finishPluginExecution(taskCache.data?.analytics, 'failure', 'crm_update', 'crm_update_failed');
        return { statusCode: 500, body: { successful: false, message: error.message || 'Async plugin callback failed' } };
    }
}

function isUniqueConstraintError(error) {
    return error?.name === 'SequelizeUniqueConstraintError';
}

async function claimCallLogCreate({ sessionId, callId }) {
    const identities = [['session', sessionId], ['call', callId]];
    const ids = identities
        .filter(([, id]) => id != null && id !== '')
        .map(([type, id]) => `callLogCreate-${type}-${createHash('sha256').update(String(id)).digest('hex')}`);
    const cacheKey = `callLogCreate-${randomUUID()}`;
    const deadline = Date.now() + CALL_LOG_CLAIM_WAIT_MS;

    // A single insert claims both identities across server instances. The
    // normal lookup applies extension and legacy identity rules inside the claim.
    for (;;) {
        const now = Date.now();
        try {
            await CacheModel.bulkCreate(ids.map(id => ({ id, cacheKey, expiry: new Date(now + CALL_LOG_CLAIM_TTL_MS) })));
            return { ids, cacheKey };
        }
        catch (error) {
            if (!isUniqueConstraintError(error)) throw error;
            const expired = await CacheModel.destroy({ where: { id: ids, expiry: { [Op.lte]: new Date(now) } } });
            if (Date.now() >= deadline) return null;
            if (!expired) await delay(CALL_LOG_CLAIM_RETRY_MS);
        }
    }
}

async function releaseCallLogCreateClaim({ ids, cacheKey }) {
    try {
        await CacheModel.destroy({ where: { id: ids, cacheKey } });
    }
    catch (error) {
        logger.error('Error releasing call log creation claim', { stack: error?.stack });
    }
}

// Two requests for the same call (e.g. server-side logging and the client) can
// still collide during a rollout if an older server writes without a claim.
async function resolveConcurrentCallLogCreate({ sessionId, extensionNumber, hashedExtensionId, platform, logId, error }) {
    let existingCallLog = null;
    try {
        existingCallLog = await CallLogModel.findOne({
            where: buildCallLogSessionWhere({
                sessionId,
                extensionNumber,
                hashedExtensionId,
            })
        });
    }
    catch (findError) {
        return handleDatabaseError(findError, 'Error finding existing call log');
    }
    if (!existingCallLog) {
        return handleDatabaseError(error, 'Error creating call log');
    }
    logger.warn('Call log was created concurrently; returning the existing record', {
        platform,
        sessionId,
        existingLogId: existingCallLog.thirdPartyLogId,
        duplicateLogId: logId,
    });
    return {
        successful: true,
        logId: existingCallLog.thirdPartyLogId,
        returnMessage: {
            message: 'Call was already logged',
            messageType: 'success',
            ttl: 2000
        }
    };
}

// A concurrent request already recorded this message, so it counts as logged.
function logConcurrentMessageLogCreate({ platform, messageId, duplicateLogId }) {
    logger.warn('Message log was created concurrently; keeping the existing record', {
        platform,
        messageId,
        duplicateLogId,
    });
}

async function createCallLog({ platform, userId, incomingData, hashedAccountId, isFromSSCL, analyticsIdentity = {} }) {
    let claim: Awaited<ReturnType<typeof claimCallLogCreate>> = null;
    try {
        const extensionNumber = getCallLogExtensionNumber(incomingData);
        const hashedExtensionId = getCallLogHashedExtensionId(incomingData);
        const { sessionId, telephonySessionId, id, source, isConferenceCall, action } = incomingData.logInfo;
        // Embeddable groups finalized conference history by telephony session.
        const isFinalizedConference = isConferenceCall === true && action !== undefined;
        if (source !== 'ringcx' && !isFinalizedConference && typeof telephonySessionId === 'string'
            && telephonySessionId && sessionId === telephonySessionId) {
            return {
                successful: false,
                returnMessage: {
                    message: 'Wait for the RingEX call record before logging this call.',
                    messageType: 'warning',
                    ttl: 3000,
                }
            };
        }
        const callId = telephonySessionId || id;
        let existingCallLog = null;
        try {
            claim = await claimCallLogCreate({ sessionId, callId });
            if (!claim) {
                return {
                    successful: false,
                    returnMessage: {
                        message: 'This call is already being logged. Please try again shortly.',
                        messageType: 'warning',
                        ttl: 3000,
                    }
                };
            }
            existingCallLog = await CallLogModel.findOne({
                where: buildCallLogSessionWhere({
                    sessionId,
                    extensionNumber,
                    hashedExtensionId,
                })
            });
            // The same call may arrive with a different sessionId format, so
            // also match on the call's own id (telephonySessionId).
            if (!existingCallLog && callId) {
                existingCallLog = await CallLogModel.findOne({
                    where: buildCallLogIdWhere({
                        id: callId,
                        extensionNumber,
                        hashedExtensionId,
                    })
                });
            }
        }
        catch (error) {
            return handleDatabaseError(error, 'Error finding existing call log');
        }
        if (existingCallLog) {
            return {
                successful: false,
                returnMessage: {
                    message: `Existing log for session ${sessionId}`,
                    messageType: 'warning',
                    ttl: 3000
                }
            }
        }
        let user = null;
        try {
            user = await UserModel.findByPk(userId);
        }
        catch (error) {
            return handleDatabaseError(error, 'Error finding user');
        }
        if (!user || !user.accessToken) {
            return {
                successful: false,
                returnMessage: {
                    message: `User not found`,
                    messageType: 'warning',
                    ttl: 5000
                }
            };
        }

        const platformModule = connectorRegistry.getConnector(platform);
        const callLog = incomingData.logInfo;
        const additionalSubmission = incomingData.additionalSubmission;
        let note = incomingData.note;
        if (process.env.USE_CACHE && isFromSSCL) {
            const noteCache = await NoteCache.get({ sessionId: incomingData.logInfo.sessionId });
            if (noteCache) {
                note = noteCache.note;
            }
        }
        let aiNote = incomingData.aiNote;
        let transcript = incomingData.transcript;
        let proxyConfig;
        const proxyId = user.platformAdditionalInfo?.proxyId;
        if (proxyId) {
            proxyConfig = await Connector.getProxyConfig(proxyId);
        }
        const authType = await platformModule.getAuthType({ proxyId, proxyConfig });
        let authHeader = '';
        switch (authType) {
            case 'oauth':
                const oauthApp = oauth.getOAuthApp((await platformModule.getOauthInfo({ tokenUrl: user?.platformAdditionalInfo?.tokenUrl, hostname: user?.hostname, proxyId, proxyConfig })));
                user = await oauth.checkAndRefreshAccessToken(oauthApp, user);
                if (!user) {
                    return {
                        successful: false,
                        returnMessage: {
                            message: `User session expired. Please connect again.`,
                            messageType: 'warning',
                            ttl: 5000
                        },
                        isRevokeUserSession: true
                    }
                }
                authHeader = `Bearer ${user.accessToken}`;
                break;
            case 'apiKey':
                const basicAuth = platformModule.getBasicAuth({ apiKey: user.accessToken });
                authHeader = `Basic ${basicAuth}`;
                break;
        }
        const contactNumber = callLog.direction === 'Inbound' ? callLog.from?.phoneNumber : callLog.to?.phoneNumber;
        const contactId = incomingData.contactId;
        if ((!contactId || contactId === 0) && !platformModule.canResolveCallLogContact?.({ callLog })) {
            return {
                successful: false,
                returnMessage: {
                    message: `Contact not found for number ${contactNumber}`,
                    messageType: 'warning',
                    ttl: 5000
                }
            };
        }
        const contactInfo = {
            id: contactId,
            phoneNumber: contactNumber,
            type: incomingData.contactType ?? "",
            name: incomingData.contactName ?? ""
        };

        const pluginWarnings = [];
        // Plugins
        const accountPlugins = await pluginCore.getPluginsFromRcAccountId({ rcAccountId: user.rcAccountId });
        const callPlugins = accountPlugins.filter(plugin => plugin.data?.supportedLogTypes?.includes('call'));
        const { syncCallPlugins, asyncCallPlugins } = splitCallPluginsByExecutionMode(callPlugins);
        incomingData = await runSyncCallPlugins({ syncCallPlugins, incomingData, user, platform, operation: 'createCallLog', analyticsIdentity });
        note = incomingData.note;
        aiNote = incomingData.aiNote;
        transcript = incomingData.transcript;

        // Compose call log details centrally
        const logFormat = platformModule.getLogFormatType ? platformModule.getLogFormatType(platform, proxyConfig) : LOG_DETAILS_FORMAT_TYPE.PLAIN_TEXT;
        let composedLogDetails = '';
        if (logFormat === LOG_DETAILS_FORMAT_TYPE.PLAIN_TEXT || logFormat === LOG_DETAILS_FORMAT_TYPE.HTML || logFormat === LOG_DETAILS_FORMAT_TYPE.MARKDOWN) {
            composedLogDetails = composeCallLog({
                logFormat,
                callLog,
                contactInfo,
                user,
                note,
                aiNote,
                transcript,
                recordingLink: callLog.recording?.link,
                voicemailLink: incomingData.voicemailLink ?? callLog.voicemail?.link,
                subject: callLog.customSubject,
                startTime: callLog.startTime,
                duration: callLog.duration,
                result: callLog.result,
                platform,
                ringSenseTranscript: incomingData.ringSenseTranscript,
                ringSenseSummary: incomingData.ringSenseSummary,
                ringSenseAIScore: incomingData.ringSenseAIScore,
                ringSenseBulletedSummary: incomingData.ringSenseBulletedSummary,
                ringSenseLink: incomingData.ringSenseLink,
            });
        }

        let { logId, returnMessage, extraDataTracking, resolvedContactId } = await platformModule.createCallLog({
            user,
            contactInfo,
            authHeader,
            callLog,
            note,
            additionalSubmission,
            aiNote,
            transcript,
            ...(incomingData.recordingUrl !== undefined && { recordingUrl: incomingData.recordingUrl }),
            ...(incomingData.recordingDownloadLink !== undefined && { recordingDownloadLink: incomingData.recordingDownloadLink }),
            voicemailLink: incomingData.voicemailLink ?? callLog.voicemail?.link,
            voicemailMessageId: incomingData.voicemailMessageId ?? callLog.voicemail?.messageId,
            ringSenseTranscript: incomingData.ringSenseTranscript,
            ringSenseSummary: incomingData.ringSenseSummary,
            ringSenseAIScore: incomingData.ringSenseAIScore,
            ringSenseBulletedSummary: incomingData.ringSenseBulletedSummary,
            ringSenseLink: incomingData.ringSenseLink,
            composedLogDetails,
            hashedAccountId,
            isFromSSCL,
            proxyConfig,
            activityCompletionReady: incomingData.activityCompletionReady,
        });
        if (!extraDataTracking) {
            extraDataTracking = {};
        }
        extraDataTracking.withSmartNoteLog = !!aiNote;
        extraDataTracking.withTranscript = !!transcript;
        if (logId) {
            try {
                const createdCallLog = await CallLogModel.create({
                    id: callId,
                    sessionId,
                    extensionNumber,
                    hashedExtensionId,
                    platform,
                    thirdPartyLogId: logId,
                    userId,
                    contactId: resolvedContactId ?? contactId
                });
                await releaseCallLogCreateClaim(claim);
                claim = null;
                if (asyncCallPlugins.length) {
                    await dispatchAsyncCallPlugins({
                        asyncCallPlugins,
                        analyticsIdentity,
                        incomingData,
                        user,
                        platform,
                        operation: 'createCallLog',
                        existingCallLog: createdCallLog,
                        hashedAccountId,
                        isFromSSCL,
                    });
                }
            }
            catch (error) {
                if (!isUniqueConstraintError(error)) {
                    return handleDatabaseError(error, 'Error creating call log');
                }
                return await resolveConcurrentCallLogCreate({
                    sessionId,
                    extensionNumber,
                    hashedExtensionId,
                    platform,
                    logId,
                    error,
                });
            }
            return {
                successful: !!logId,
                logId,
                ...(resolvedContactId ? { contactId: resolvedContactId } : {}),
                returnMessage: mergePluginWarnings({ returnMessage, warningMessages: pluginWarnings }),
                extraDataTracking
            };
        }
        else {
            return {
                successful: false,
                returnMessage
            };
        }
    } catch (e) {
        return handleApiError(e, platform, 'createCallLog', { userId });
    } finally {
        if (claim) await releaseCallLogCreateClaim(claim);
    }
}

async function getCallLog({ userId, sessionIds, extensionNumber, hashedExtensionId, platform, requireDetails }) {
    try {
        let user = await UserModel.findByPk(userId);
        if (!user || !user.accessToken) {
            // See findContact: a missing credential is a dead session, not a retryable failure.
            return {
                successful: false,
                message: `Contact not found`,
                errorCode: CRM_ERROR_CODE.SESSION_INVALID
            };
        }
        let logs = [];
        let returnMessage = null;
        let extraDataTracking = {};

        // Handle undefined or null sessionIds
        if (!sessionIds) {
            return { successful: false, message: `No session IDs provided` };
        }

        let sessionIdsArray = sessionIds.split(',');
        if (sessionIdsArray.length > 5) {
            sessionIdsArray = sessionIdsArray.slice(0, 5);
        }

        if (requireDetails) {
            const proxyId = user.platformAdditionalInfo?.proxyId;
            let proxyConfig = null;
            if (proxyId) {
                proxyConfig = await Connector.getProxyConfig(proxyId);
            }
            const platformModule = connectorRegistry.getConnector(platform);
            const authType = await platformModule.getAuthType({ proxyId, proxyConfig });
            let authHeader = '';
            switch (authType) {
                case 'oauth':
                    const oauthApp = oauth.getOAuthApp((await platformModule.getOauthInfo({ tokenUrl: user?.platformAdditionalInfo?.tokenUrl, hostname: user?.hostname, proxyId, proxyConfig })));
                    user = await oauth.checkAndRefreshAccessToken(oauthApp, user);
                    if (!user) {
                        return {
                            successful: false,
                            returnMessage: {
                                message: `User session expired. Please connect again.`,
                                messageType: 'warning',
                                ttl: 5000
                            },
                            isRevokeUserSession: true
                        }
                    }
                    authHeader = `Bearer ${user.accessToken}`;
                    break;
                case 'apiKey':
                    const basicAuth = platformModule.getBasicAuth({ apiKey: user.accessToken });
                    authHeader = `Basic ${basicAuth}`;
                    break;
            }
            const callLogs = await CallLogModel.findAll({
                where: buildCallLogSessionWhere({
                    sessionIds: sessionIdsArray,
                    extensionNumber,
                    hashedExtensionId,
                }),
                order: [['hashedExtensionId', 'ASC'], ['extensionNumber', 'ASC']]
            });
            for (const sId of sessionIdsArray) {
                if (sId == 0) {
                    logs.push({ sessionId: sId, matched: false });
                    continue;
                }
                const callLog = findMatchingCallLog(callLogs, sId, extensionNumber, hashedExtensionId);
                if (!callLog) {
                    logs.push({ sessionId: sId, matched: false });
                }
                else {
                    const getCallLogResult = await platformModule.getCallLog({ user, telephonySessionId: callLog.id, callLogId: callLog.thirdPartyLogId, contactId: callLog.contactId, authHeader, proxyConfig });
                    returnMessage = getCallLogResult.returnMessage;
                    extraDataTracking = getCallLogResult.extraDataTracking;
                    logs.push({ sessionId: callLog.sessionId, matched: true, logId: callLog.thirdPartyLogId, logData: getCallLogResult.callLogInfo });
                }
            }
        }
        else {
            const callLogs = await CallLogModel.findAll({
                where: buildCallLogSessionWhere({
                    sessionIds: sessionIdsArray,
                    extensionNumber,
                    hashedExtensionId,
                }),
                order: [['hashedExtensionId', 'ASC'], ['extensionNumber', 'ASC']]
            });
            for (const sId of sessionIdsArray) {
                const callLog = findMatchingCallLog(callLogs, sId, extensionNumber, hashedExtensionId);
                if (!callLog) {
                    logs.push({ sessionId: sId, matched: false });
                }
                else {
                    logs.push({ sessionId: callLog.sessionId, matched: true, logId: callLog.thirdPartyLogId });
                }
            }
        }
        return { successful: true, logs, returnMessage, extraDataTracking };
    }
    catch (e) {
        return handleApiError(e, platform, 'getCallLog', { userId, sessionIds, requireDetails, extensionNumber, hashedExtensionId });
    }
}

async function updateCallLog({ platform, userId, incomingData, hashedAccountId, isFromSSCL, analyticsIdentity = {} }) {
    try {
        const extensionNumber = getCallLogExtensionNumber(incomingData);
        const hashedExtensionId = getCallLogHashedExtensionId(incomingData);
        let existingCallLog = null;
        try {
            existingCallLog = await CallLogModel.findOne({
                where: buildCallLogSessionWhere({
                    sessionId: incomingData.sessionId,
                    extensionNumber,
                    hashedExtensionId,
                })
            });
        }
        catch (error) {
            return handleDatabaseError(error, 'Error finding existing call log');
        }
        if (existingCallLog) {
            let user = await UserModel.findByPk(userId);
            if (!user || !user.accessToken) {
                return { successful: false, message: `Contact not found` };
            }
            const platformModule = connectorRegistry.getConnector(platform);
            const proxyId = user.platformAdditionalInfo?.proxyId;
            let proxyConfig = null;
            if (proxyId) {
                proxyConfig = await Connector.getProxyConfig(proxyId);
            }
            const authType = await platformModule.getAuthType({ proxyId, proxyConfig });
            let authHeader = '';
            switch (authType) {
                case 'oauth':
                    const oauthApp = oauth.getOAuthApp((await platformModule.getOauthInfo({ tokenUrl: user?.platformAdditionalInfo?.tokenUrl, hostname: user?.hostname, proxyId, proxyConfig })));
                    user = await oauth.checkAndRefreshAccessToken(oauthApp, user);
                    if (!user) {
                        return {
                            successful: false,
                            returnMessage: {
                                message: `User session expired. Please connect again.`,
                                messageType: 'warning',
                                ttl: 5000
                            },
                            isRevokeUserSession: true
                        }
                    }
                    authHeader = `Bearer ${user.accessToken}`;
                    break;
                case 'apiKey':
                    const basicAuth = platformModule.getBasicAuth({ apiKey: user.accessToken });
                    authHeader = `Basic ${basicAuth}`;
                    break;
            }

            const pluginWarnings = [];
            // Plugins
            const accountPlugins = await pluginCore.getPluginsFromRcAccountId({ rcAccountId: user.rcAccountId });
            const callPlugins = accountPlugins.filter(plugin => plugin.data?.supportedLogTypes?.includes('call'));
            const { syncCallPlugins, asyncCallPlugins } = splitCallPluginsByExecutionMode(callPlugins);
            incomingData = await runSyncCallPlugins({ syncCallPlugins, incomingData, user, platform, operation: 'updateCallLog', analyticsIdentity });

            // Fetch existing call log details once to avoid duplicate API calls
            let existingCallLogDetails = null;    // Compose updated call log details centrally
            const logFormat = platformModule.getLogFormatType ? platformModule.getLogFormatType(platform, proxyConfig) : LOG_DETAILS_FORMAT_TYPE.PLAIN_TEXT;
            let composedLogDetails = '';
            if (logFormat === LOG_DETAILS_FORMAT_TYPE.PLAIN_TEXT || logFormat === LOG_DETAILS_FORMAT_TYPE.HTML || logFormat === LOG_DETAILS_FORMAT_TYPE.MARKDOWN) {
                let existingBody = '';
                try {
                    const getLogResult = await platformModule.getCallLog({
                        user,
                        telephonySessionId: existingCallLog.id,
                        callLogId: existingCallLog.thirdPartyLogId,
                        contactId: existingCallLog.contactId,
                        authHeader,
                        proxyConfig,
                    });
                    existingCallLogDetails = getLogResult?.callLogInfo?.fullLogResponse;
                    // Extract existing body from the platform-specific response
                    if (getLogResult.callLogInfo?.fullBody) {
                        existingBody = getLogResult.callLogInfo.fullBody;
                    } else if (getLogResult.callLogInfo?.note) {
                        existingBody = getLogResult.callLogInfo.note;
                    }
                } catch (error) {
                    logger.error('Error getting existing log details, proceeding with empty body', { stack: error.stack });
                }
                composedLogDetails = composeCallLog({
                    logFormat,
                    existingBody,
                    callLog: {
                        sessionId: existingCallLog.sessionId,
                        startTime: incomingData.startTime,
                        duration: incomingData.duration,
                        result: incomingData.result,
                        direction: incomingData.direction,
                        from: incomingData.from,
                        to: incomingData.to,
                        legs: incomingData.legs || [],
                        ringcx: incomingData.ringcx,
                    },
                    contactInfo: null, // Not needed for updates
                    user,
                    note: incomingData.note,
                    aiNote: incomingData.aiNote,
                    transcript: incomingData.transcript,
                    recordingLink: incomingData.recordingLink,
                    voicemailLink: incomingData.voicemailLink,
                    subject: incomingData.subject,
                    startTime: incomingData.startTime,
                    duration: incomingData.duration,
                    result: incomingData.result,
                    ringSenseTranscript: incomingData.ringSenseTranscript,
                    ringSenseSummary: incomingData.ringSenseSummary,
                    ringSenseAIScore: incomingData.ringSenseAIScore,
                    ringSenseBulletedSummary: incomingData.ringSenseBulletedSummary,
                    ringSenseLink: incomingData.ringSenseLink,
                });
            }

            let { updatedNote, returnMessage, extraDataTracking } = await platformModule.updateCallLog({
                user,
                existingCallLog,
                authHeader,
                recordingLink: incomingData.recordingLink,
                recordingDownloadLink: incomingData.recordingDownloadLink,
                ...(incomingData.recordingUrl !== undefined && { recordingUrl: incomingData.recordingUrl }),
                voicemailLink: incomingData.voicemailLink,
                voicemailMessageId: incomingData.voicemailMessageId,
                subject: incomingData.subject,
                note: incomingData.note,
                startTime: incomingData.startTime,
                duration: incomingData.duration,
                result: incomingData.result,
                ...(incomingData.status !== undefined && { status: incomingData.status }),
                aiNote: incomingData.aiNote,
                transcript: incomingData.transcript,
                legs: incomingData.legs || [],
                ringSenseTranscript: incomingData.ringSenseTranscript,
                ringSenseSummary: incomingData.ringSenseSummary,
                ringSenseAIScore: incomingData.ringSenseAIScore,
                ringSenseBulletedSummary: incomingData.ringSenseBulletedSummary,
                ringSenseLink: incomingData.ringSenseLink,
                additionalSubmission: incomingData.additionalSubmission,
                composedLogDetails,
                existingCallLogDetails,  // Pass the fetched details to avoid duplicate API calls
                hashedAccountId,
                isFromSSCL,
                proxyConfig,
                activityCompletionReady: incomingData.activityCompletionReady,
            });
            if (asyncCallPlugins.length) {
                await dispatchAsyncCallPlugins({
                    asyncCallPlugins,
                    analyticsIdentity,
                    incomingData,
                    user,
                    platform,
                    operation: 'updateCallLog',
                    existingCallLog,
                    hashedAccountId,
                    isFromSSCL,
                });
            }
            return {
                successful: true,
                logId: existingCallLog.thirdPartyLogId,
                updatedNote,
                returnMessage: mergePluginWarnings({ returnMessage, warningMessages: pluginWarnings }),
                extraDataTracking,
            };
        }
        return { successful: false };
    } catch (e) {
        return handleApiError(e, platform, 'updateCallLog', { userId });
    }
}

async function createMessageLog({ platform, userId, incomingData, hashedAccountId, analyticsIdentity = {} }) {
    try {
        let returnMessage = null;
        let extraDataTracking = {};
        if (!Array.isArray(incomingData?.logInfo?.messages) || incomingData.logInfo.messages.length === 0) {
            return {
                successful: false,
                returnMessage:
                {
                    message: 'No message to log.',
                    messageType: 'warning',
                    ttl: 3000
                }
            }
        }
        const platformModule = connectorRegistry.getConnector(platform);
        const conversationCorrespondents = Array.isArray(incomingData.logInfo?.correspondents)
            ? incomingData.logInfo.correspondents
            : [];
        const contactNumber = conversationCorrespondents[0]?.phoneNumber;
        const additionalSubmission = incomingData.additionalSubmission;
        let user = null;
        try {
            user = await UserModel.findByPk(userId);
        }
        catch (error) {
            return handleDatabaseError(error, 'Error finding user');
        }
        if (!user || !user.accessToken) {
            return {
                successful: false,
                returnMessage:
                {
                    message: `Contact not found`,
                    messageType: 'warning',
                    ttl: 5000
                }
            };
        }
        const proxyId = user.platformAdditionalInfo?.proxyId;
        let proxyConfig = null;
        if (proxyId) {
            proxyConfig = await Connector.getProxyConfig(proxyId);
        }
        const authType = await platformModule.getAuthType({ proxyId, proxyConfig });
        let authHeader = '';
        switch (authType) {
            case 'oauth':
                const oauthApp = oauth.getOAuthApp((await platformModule.getOauthInfo({ tokenUrl: user?.platformAdditionalInfo?.tokenUrl, hostname: user?.hostname, proxyId, proxyConfig })));
                user = await oauth.checkAndRefreshAccessToken(oauthApp, user);
                if (!user) {
                    return {
                        successful: false,
                        returnMessage: {
                            message: `User session expired. Please connect again.`,
                            messageType: 'warning',
                            ttl: 5000
                        },
                        isRevokeUserSession: true
                    }
                }
                authHeader = `Bearer ${user.accessToken}`;
                break;
            case 'apiKey':
                const basicAuth = platformModule.getBasicAuth({ apiKey: user.accessToken });
                authHeader = `Basic ${basicAuth}`;
                break;
        }
        const contactId = incomingData.contactId;
        if (!contactId) {
            return {
                successful: false,
                returnMessage:
                {
                    message: `Contact not found for number ${contactNumber}`,
                    messageType: 'warning',
                    ttl: 5000
                }
            };
        }
        const contactInfo = {
            id: contactId,
            phoneNumber: contactNumber,
            type: incomingData.contactType ?? "",
            name: incomingData.contactName ?? ""
        };
        const isGroupSMS = conversationCorrespondents.length > 1;
        // For shared SMS
        const assigneeName = incomingData.logInfo.assignee?.name;
        const ownerName = incomingData.logInfo.owner?.name;
        const isSharedSMS = !!ownerName;

        const pluginWarnings = [];
        // Plugins
        const isSMS = incomingData.logInfo.messages.some(m => m.type === 'SMS');
        const isFax = incomingData.logInfo.messages.some(m => m.type === 'Fax');
        const accountPlugins = await pluginCore.getPluginsFromRcAccountId({ rcAccountId: user.rcAccountId });
        const smsPlugins = isSMS ? accountPlugins.filter(plugin => plugin.data?.supportedLogTypes?.includes('sms')) : [];
        const faxPlugins = isFax ? accountPlugins.filter(plugin => plugin.data?.supportedLogTypes?.includes('fax')) : [];
        const plugins = [...smsPlugins.map(plugin => ({ plugin, logType: 'sms' })), ...faxPlugins.map(plugin => ({ plugin, logType: 'fax' }))];
        for (const { plugin, logType } of plugins) {
            if (plugin.data.isAsync) {
                await dispatchAsyncCallPlugin({ plugin, incomingData, user, platform, operation: 'createMessageLog',
                    existingCallLog: null, hashedAccountId, isFromSSCL: false, analyticsIdentity, logType });
                continue;
            }
            const execution = startPluginExecution({ plugin, user, platform, logType, operation: 'createMessageLog', analyticsIdentity });
            try {
                if (!plugin.data.endpointUrl) throw new Error('Plugin URL is not set');
                const response = await pluginHttp.post(plugin.data.endpointUrl, {
                    data: incomingData,
                    config: await pluginCore.getPluginConfigForUser({ user, pluginId: plugin.id }),
                }, { headers: { Authorization: `Bearer ${plugin.data.jwtToken}` } });
                const refreshedToken = pluginCore.getRefreshedJwtTokenFromHeaders({ headers: response.headers });
                if (refreshedToken) {
                    pluginCore.persistPluginData({ rcAccountId: user.rcAccountId, platformName: platform,
                        pluginId: plugin.id, jwtToken: refreshedToken });
                }
                incomingData = response.data;
                finishPluginExecution(execution, 'success');
            } catch (error) {
                finishPluginExecution(execution, pluginErrorCode(error) === 'timeout' ? 'timeout' : 'failure', 'processing', pluginErrorCode(error));
                throw error;
            }
        }

        // Case: selective message logging.
        // The client explicitly selects a set of messages that should be logged
        // as a single CRM entry. Store each selected message in `messageLogs`,
        // the same message-to-CRM mapping table used by the normal path, so
        // duplicate detection and logged-state matching have one source of truth.
        const rawSelectedMessageIds = incomingData.selectedMessageIds ?? incomingData.logInfo?.selectedMessageIds;
        const parsedSelectedMessageIds = rawSelectedMessageIds == null
            ? null
            : SelectedMessageIdsSchema.safeParse(rawSelectedMessageIds);
        if (parsedSelectedMessageIds && !parsedSelectedMessageIds.success) {
            return {
                successful: false,
                returnMessage: {
                    message: 'Invalid message selection.',
                    messageType: 'warning',
                    ttl: 3000
                }
            };
        }
        const selectedMessageIds = parsedSelectedMessageIds?.data ?? [];
        if (selectedMessageIds.length > 0) {
            // A selection must never fall back to the whole-conversation path,
            // which would log messages the user did not pick.
            return await logSelectedMessagesAsSingleEntry({
                platform,
                userId,
                user,
                incomingData,
                platformModule,
                contactInfo,
                assigneeName,
                ownerName,
                authHeader,
                additionalSubmission,
                proxyConfig,
                selectedMessageIds,
                pluginWarnings,
            });
        }

        let messageIds = [];
        const correspondents = [];
        if (isGroupSMS) {
            messageIds = incomingData.logInfo.messages.map(m => { return { id: m.id.toString() + `-${incomingData.contactId}` }; });
            for (var i = 0; i < conversationCorrespondents.length; i++) {
                // find cached contact by composite key; findByPk expects raw PK values, so use where clause
                const correspondentContactInfo = await AccountDataModel.findOne({
                    where: {
                        rcAccountId: user.rcAccountId,
                        platformName: platform,
                        dataKey: `contact-${conversationCorrespondents[i].phoneNumber}`
                    }
                })
                if (correspondentContactInfo && correspondentContactInfo.data[0]?.name != incomingData.contactName) {
                    correspondents.push(correspondentContactInfo.data);
                }
            }
        }
        else {
            messageIds = incomingData.logInfo.messages.map(m => { return { id: m.id.toString() }; });
        }
        let existingMessages = null;
        try {
            // `id` is the table's only primary key, so a message id logged by any
            // user or CRM must be skipped here or the insert below would conflict
            // after the CRM entry has already been written.
            existingMessages = await MessageLogModel.findAll({
                where: {
                    [Op.or]: messageIds
                }
            });
        }
        catch (error) {
            return handleDatabaseError(error, 'Error finding existing messages');
        }
        const existingIds = existingMessages.map(m => m.id);
        const logIds = [];
        // Case: Shared SMS
        if (isSharedSMS) {
            // Shared SMS is one CRM entry updated by every user on the thread.
            // Do not scope this lookup to the current user, or the next user
            // creates a duplicate entry instead of updating the shared one.
            const existingMessageLog = await MessageLogModel.findOne({
                where: {
                    conversationLogId: incomingData.logInfo.conversationLogId,
                    thirdPartyLogId: { [Op.ne]: SELECTED_MESSAGE_LOG_PENDING_ID }
                }
            });
            if (existingMessageLog?.platform && existingMessageLog.platform !== platform) {
                return {
                    successful: false,
                    returnMessage: {
                        message: 'This conversation is already logged to another CRM.',
                        messageType: 'warning',
                        ttl: 3000
                    }
                };
            }
            const sharedSMSLogContent = composeSharedSMSLog({ logFormat: platformModule.getLogFormatType(platform, proxyConfig), conversation: incomingData.logInfo, contactName: contactInfo.name, timezoneOffset: user.timezoneOffset, customSubject: incomingData.logInfo?.customSubject });
            if (existingMessageLog) {
                const updateMessageResult = await platformModule.updateMessageLog({ user, contactInfo, sharedSMSLogContent, existingMessageLog: existingMessageLog, authHeader, additionalSubmission, proxyConfig });
                returnMessage = updateMessageResult?.returnMessage;
            }
            else {
                const createMessageLogResult = await platformModule.createMessageLog({ user, contactInfo, sharedSMSLogContent, authHeader, additionalSubmission, proxyConfig, hashedAccountId });
                returnMessage = createMessageLogResult?.returnMessage;
                extraDataTracking = createMessageLogResult.extraDataTracking;
                if (createMessageLogResult.logId) {
                    try {
                        const createdMessageLog =
                            await MessageLogModel.create({
                                id: incomingData.logInfo.conversationLogId,
                                platform,
                                conversationId: incomingData.logInfo.conversationId,
                                thirdPartyLogId: createMessageLogResult.logId,
                                userId,
                                conversationLogId: incomingData.logInfo.conversationLogId,
                            contactId: incomingData.contactId
                            });
                        logIds.push(createdMessageLog.id);
                    } catch (error) {
                        if (!isUniqueConstraintError(error)) {
                            return handleDatabaseError(error, 'Error creating message log');
                        }
                        logConcurrentMessageLogCreate({ platform, messageId: incomingData.logInfo.conversationLogId, duplicateLogId: createMessageLogResult.logId });
                        logIds.push(incomingData.logInfo.conversationLogId);
                    }
                }
            }
        }
        // Case: normal SMS
        else {
            if (isGroupSMS) {
                // eslint-disable-next-line no-param-reassign
                incomingData.logInfo.conversationLogId = incomingData.logInfo.conversationLogId + `-${incomingData.contactId}`;
                // eslint-disable-next-line no-param-reassign
                incomingData.logInfo.conversationId = incomingData.logInfo.conversationId + `-${incomingData.contactId}`;
            }
            // reverse the order of messages to log the oldest message first
            const reversedMessages = incomingData.logInfo.messages.reverse();
            for (const message of reversedMessages) {
                if (isGroupSMS) {
                    message.id = message.id.toString() + `-${incomingData.contactId}`;
                }
                if (existingIds.includes(message.id.toString())) {
                    continue;
                }
                let recordingLink = null;
                if (message.attachments && message.attachments.some(a => a.type === 'AudioRecording')) {
                    recordingLink = message.attachments.find(a => a.type === 'AudioRecording').link;
                }
                let faxDocLink = null;
                let faxDownloadLink = null;
                if (message.attachments && message.attachments.some(a => a.type === 'RenderedDocument') && incomingData.logInfo.rcAccessToken) {
                    faxDocLink = message.attachments.find(a => a.type === 'RenderedDocument').link;
                    faxDownloadLink = message.attachments.find(a => a.type === 'RenderedDocument').uri + `?access_token=${incomingData.logInfo.rcAccessToken}`
                }
                let imageLink = null;
                let imageDownloadLink = null;
                let imageContentType = null;
                if (message.attachments && message.attachments.some(a => a.type === 'MmsAttachment' && a.contentType.startsWith('image/')) && incomingData.logInfo.rcAccessToken) {
                    const imageAttachment = message.attachments.find(a => a.type === 'MmsAttachment' && a.contentType.startsWith('image/'));
                    if (imageAttachment) {
                        imageLink = getMediaReaderLinkByPlatformMediaLink(imageAttachment?.uri);
                        imageDownloadLink = imageAttachment?.uri + `?access_token=${incomingData.logInfo.rcAccessToken}`;
                        imageContentType = imageAttachment?.contentType;
                    }
                }
                let videoLink = null;
                if (message.attachments && message.attachments.some(a => a.type === 'MmsAttachment')) {
                    const imageAttachment = message.attachments.find(a => a.type === 'MmsAttachment' && a.contentType.startsWith('image/'));
                    if (imageAttachment) {
                        imageLink = getMediaReaderLinkByPlatformMediaLink(imageAttachment?.uri);
                    }
                    const videoAttachment = message.attachments.find(a => a.type === 'MmsAttachment' && a.contentType.startsWith('video/'));
                    if (videoAttachment) {
                        videoLink = getMediaReaderLinkByPlatformMediaLink(videoAttachment?.uri);
                    }
                }
                const existingSameDateMessageLog = await MessageLogModel.findOne({
                    where: {
                        conversationLogId: incomingData.logInfo.conversationLogId,
                        userId,
                        platform,
                        thirdPartyLogId: { [Op.ne]: SELECTED_MESSAGE_LOG_PENDING_ID }
                    }
                });
                let crmLogId = ''
                if (existingSameDateMessageLog) {
                    const updateMessageResult = await platformModule.updateMessageLog({ user, contactInfo, assigneeName, ownerName, existingMessageLog: existingSameDateMessageLog, message, authHeader, additionalSubmission, imageLink, imageDownloadLink, imageContentType, videoLink, proxyConfig });
                    crmLogId = existingSameDateMessageLog.thirdPartyLogId;
                    returnMessage = updateMessageResult?.returnMessage;
                    extraDataTracking = updateMessageResult.extraDataTracking;
                }
                else {
                    const createMessageLogResult = await platformModule.createMessageLog({ user, contactInfo, correspondents, assigneeName, ownerName, authHeader, message, additionalSubmission, recordingLink, faxDocLink, faxDownloadLink, imageLink, imageDownloadLink, imageContentType, videoLink, proxyConfig, hashedAccountId });
                    crmLogId = createMessageLogResult.logId;
                    returnMessage = createMessageLogResult?.returnMessage;
                    extraDataTracking = createMessageLogResult.extraDataTracking;
                }
                if (crmLogId) {
                    try {
                        const createdMessageLog =
                            await MessageLogModel.create({
                                id: message.id.toString(),
                                platform,
                                conversationId: incomingData.logInfo.conversationId,
                                thirdPartyLogId: crmLogId,
                                userId,
                                conversationLogId: incomingData.logInfo.conversationLogId,
                                contactId: incomingData.contactId
                            });
                        logIds.push(createdMessageLog.id);
                    } catch (error) {
                        if (!isUniqueConstraintError(error)) {
                            return handleDatabaseError(error, 'Error creating message log');
                        }
                        logConcurrentMessageLogCreate({ platform, messageId: message.id.toString(), duplicateLogId: crmLogId });
                        logIds.push(message.id.toString());
                    }
                }
            }
        }
        return {
            successful: true,
            logIds,
            returnMessage: mergePluginWarnings({ returnMessage, warningMessages: pluginWarnings }),
            extraDataTracking
        };
    }
    catch (e) {
        return handleApiError(e, platform, 'createMessageLog', { userId });
    }
}

function selectedMessagesInProgressResponse() {
    return {
        successful: false,
        returnMessage: {
            message: 'These messages are already being logged. Please try again shortly.',
            messageType: 'warning',
            ttl: 3000
        }
    };
}

async function releaseSelectedMessageClaims(claimedIds) {
    try {
        await MessageLogModel.destroy({
            where: {
                id: { [Op.in]: claimedIds },
                thirdPartyLogId: SELECTED_MESSAGE_LOG_PENDING_ID
            }
        });
    }
    catch (error) {
        // An unreleased claim expires after SELECTED_MESSAGE_LOG_PENDING_TTL_MS.
        logger.error('Error releasing selected message log claims', { stack: error?.stack });
    }
}

// Logs an explicit set of selected messages as a single CRM entry and records a
// per-message `messageLogs` row so the client can render a { messageId: logId } map.
// All selected messages are composed into one note (via the shared-SMS composer)
// and written with a single createMessageLog call, so they land in one CRM
// record rather than being created/appended one by one.
async function logSelectedMessagesAsSingleEntry({
    platform,
    userId,
    user,
    incomingData,
    platformModule,
    contactInfo,
    assigneeName,
    ownerName,
    authHeader,
    additionalSubmission,
    proxyConfig,
    selectedMessageIds,
    pluginWarnings,
}) {
    let returnMessage = null;
    let extraDataTracking = {};

    const conversationId = incomingData.logInfo.conversationId;
    const selectedIdSet = new Set(selectedMessageIds.map(id => id.toString()));
    const selectedMessages = incomingData.logInfo.messages.filter(m => selectedIdSet.has(m.id.toString()));
    if (selectedMessages.length === 0) {
        return {
            successful: false,
            returnMessage: {
                message: 'No selected message to log.',
                messageType: 'warning',
                ttl: 3000
            }
        };
    }

    // Resolve group-SMS correspondents the same way the daily-digest path does.
    const correspondents = [];
    const conversationCorrespondents = Array.isArray(incomingData.logInfo?.correspondents)
        ? incomingData.logInfo.correspondents
        : [];
    if (conversationCorrespondents.length > 1) {
        for (let i = 0; i < conversationCorrespondents.length; i++) {
            const correspondentContactInfo = await AccountDataModel.findOne({
                where: {
                    rcAccountId: user.rcAccountId,
                    platformName: platform,
                    dataKey: `contact-${conversationCorrespondents[i].phoneNumber}`
                }
            });
            if (correspondentContactInfo && correspondentContactInfo.data[0]?.name != incomingData.contactName) {
                correspondents.push(correspondentContactInfo.data);
            }
        }
    }

    let existingMessageLogs = [];
    try {
        // Not scoped by user/platform: `id` is the only primary key, so any
        // existing row for a selected id blocks inserting it again.
        existingMessageLogs = await MessageLogModel.findAll({
            where: {
                id: { [Op.in]: [...selectedIdSet] }
            }
        });
    }
    catch (error) {
        return handleDatabaseError(error, 'Error finding existing message logs');
    }
    const messageLogs = {};
    const loggedElsewhereIds = [];
    const abandonedClaimIds = [];
    let hasActiveClaim = false;
    for (const log of existingMessageLogs) {
        if (log.thirdPartyLogId === SELECTED_MESSAGE_LOG_PENDING_ID) {
            const claimedAt = new Date(log.updatedAt ?? log.createdAt).getTime();
            if (!Number.isFinite(claimedAt) || Date.now() - claimedAt > SELECTED_MESSAGE_LOG_PENDING_TTL_MS) {
                abandonedClaimIds.push(log.id);
            }
            else {
                hasActiveClaim = true;
            }
            continue;
        }
        // Never expose another user's or CRM's record id to this user.
        if (log.userId === userId && log.platform === platform) {
            messageLogs[log.id] = log.thirdPartyLogId;
        }
        else {
            loggedElsewhereIds.push(log.id);
        }
    }
    if (hasActiveClaim) {
        return selectedMessagesInProgressResponse();
    }
    if (abandonedClaimIds.length > 0) {
        try {
            await MessageLogModel.destroy({
                where: {
                    id: { [Op.in]: abandonedClaimIds },
                    thirdPartyLogId: SELECTED_MESSAGE_LOG_PENDING_ID
                }
            });
        }
        catch (error) {
            return handleDatabaseError(error, 'Error releasing abandoned message logs');
        }
    }
    if (loggedElsewhereIds.length > 0) {
        pluginWarnings.push(`${loggedElsewhereIds.length} selected message(s) were already logged by another user or CRM and were skipped.`);
    }
    const abandonedClaimIdSet = new Set(abandonedClaimIds);
    const alreadyLoggedIds = new Set(
        existingMessageLogs.map(log => log.id).filter(id => !abandonedClaimIdSet.has(id))
    );

    const messagesToLog = selectedMessages
        .filter(m => !alreadyLoggedIds.has(m.id.toString()))
        // oldest first so the single entry reads chronologically
        .sort((a, b) => new Date(a.creationTime).getTime() - new Date(b.creationTime).getTime());

    if (messagesToLog.length === 0) {
        return {
            successful: true,
            logIds: Object.values(messageLogs),
            messageLogs,
            returnMessage: mergePluginWarnings({
                returnMessage: {
                    message: 'Selected messages already logged.',
                    messageType: 'success',
                    ttl: 2000
                },
                warningMessages: pluginWarnings
            })
        };
    }

    // Compose every selected message into one note and write it in a single
    // createMessageLog call, using the same shared-SMS content mechanism that all
    // connectors already support. messagesToLog is oldest-first, so the first
    // message drives the conversation's created date.
    const logFormat = platformModule.getLogFormatType
        ? platformModule.getLogFormatType(platform, proxyConfig)
        : LOG_DETAILS_FORMAT_TYPE.PLAIN_TEXT;
    const conversationCreatedDate = messagesToLog[0]?.creationTime;
    const sharedSMSLogContent = composeSharedSMSLog({
        logFormat,
        includeTime: true,
        entryOrder: 'oldestFirst',
        conversation: {
            ...incomingData.logInfo,
            creationTime: conversationCreatedDate,
            messages: messagesToLog,
            // Adapt RingCentral message-store records into the entity shape the
            // shared-SMS composer expects.
            entities: messagesToLog.map(m => ({
                recordType: 'AliveMessage',
                creationTime: m.creationTime,
                direction: m.direction,
                from: m.from,
                author: m.from,
                subject: m.subject,
                text: m.subject,
            })),
        },
        contactName: contactInfo.name,
        timezoneOffset: user.timezoneOffset,
        customSubject: incomingData.logInfo?.customSubject,
    });
    // Connectors that key the CRM record date off the conversation read this.
    sharedSMSLogContent.conversationCreatedDate = conversationCreatedDate;

    // Claim the rows before writing to the CRM. `id` is the primary key, so a
    // concurrent request for the same messages fails here instead of creating
    // a second CRM entry.
    const claimedIds = messagesToLog.map(message => message.id.toString());
    try {
        await MessageLogModel.bulkCreate(claimedIds.map(id => ({
            id,
            conversationId,
            // Left empty so the daily-entry lookups by conversationLogId never
            // append unrelated messages to this standalone selected entry.
            conversationLogId: null,
            thirdPartyLogId: SELECTED_MESSAGE_LOG_PENDING_ID,
            userId,
            platform,
            contactId: incomingData.contactId
        })));
    }
    catch (error) {
        if (error?.name === 'SequelizeUniqueConstraintError') {
            return selectedMessagesInProgressResponse();
        }
        return handleDatabaseError(error, 'Error creating message logs');
    }

    let createResult;
    try {
        createResult = await platformModule.createMessageLog({
            user,
            contactInfo,
            correspondents,
            assigneeName,
            ownerName,
            messages: messagesToLog,
            sharedSMSLogContent,
            authHeader,
            additionalSubmission,
            proxyConfig
        });
    }
    catch (error) {
        await releaseSelectedMessageClaims(claimedIds);
        throw error;
    }
    // Normalize to a string; connectors may return a numeric logId (e.g. clio).
    const crmLogId = createResult?.logId != null ? String(createResult.logId) : null;
    returnMessage = createResult?.returnMessage;
    extraDataTracking = createResult?.extraDataTracking;

    if (!crmLogId) {
        await releaseSelectedMessageClaims(claimedIds);
        return {
            successful: false,
            returnMessage: returnMessage ?? {
                message: 'Failed to log selected messages.',
                messageType: 'warning',
                ttl: 3000
            },
            extraDataTracking
        };
    }

    // Point every claimed message at the single CRM record.
    try {
        await MessageLogModel.update(
            { thirdPartyLogId: crmLogId },
            {
                where: {
                    id: { [Op.in]: claimedIds },
                    thirdPartyLogId: SELECTED_MESSAGE_LOG_PENDING_ID
                }
            }
        );
        for (const id of claimedIds) {
            messageLogs[id] = crmLogId;
        }
    }
    catch (error) {
        return handleDatabaseError(error, 'Error creating message logs');
    }

    return {
        successful: true,
        logId: crmLogId,
        logIds: Object.values(messageLogs),
        messageLogs,
        returnMessage: mergePluginWarnings({ returnMessage, warningMessages: pluginWarnings }),
        extraDataTracking
    };
}

// Returns which of the requested message ids are already logged and their CRM
// log record ids so the client can render logged icons.
async function getMessageLog({ userId, platform, conversationId, messageIds }) {
    try {
        const user = await UserModel.findByPk(userId);
        if (!user || !user.accessToken) {
            return {
                successful: false,
                returnMessage: {
                    message: 'User not found',
                    messageType: 'warning',
                    ttl: 3000
                }
            };
        }
        const requestedIds: string[] = normalizeMessageIdArray(messageIds);
        if (!conversationId && requestedIds.length === 0) {
            return {
                successful: false,
                returnMessage: {
                    message: 'No conversationId or messageIds provided',
                    messageType: 'warning',
                    ttl: 3000
                }
            };
        }
        const where: any = {
            userId,
            platform,
            thirdPartyLogId: { [Op.ne]: SELECTED_MESSAGE_LOG_PENDING_ID }
        };
        if (conversationId) {
            where.conversationId = conversationId;
        }
        if (requestedIds.length > 0) {
            where.id = { [Op.in]: requestedIds };
        }
        let messageLogRows = [];
        try {
            messageLogRows = await MessageLogModel.findAll({ where });
        }
        catch (error) {
            return handleDatabaseError(error, 'Error finding message logs');
        }
        const messageLogs = {};
        const messageLogRowsById = {};
        for (const log of messageLogRows) {
            messageLogs[log.id] = log.thirdPartyLogId;
            messageLogRowsById[log.id] = log;
        }
        let logs;
        if (requestedIds.length > 0) {
            logs = requestedIds.map(id => messageLogs[id]
                ? {
                    messageId: id,
                    matched: true,
                    logId: messageLogs[id],
                    contactId: messageLogRowsById[id].contactId
                }
                : { messageId: id, matched: false });
        }
        else {
            logs = messageLogRows.map(log => ({
                messageId: log.id,
                matched: true,
                logId: log.thirdPartyLogId,
                contactId: log.contactId
            }));
        }
        return { successful: true, logs, messageLogs };
    }
    catch (e) {
        return handleApiError(e, platform, 'getMessageLog', { userId, conversationId, messageIds });
    }
}

async function saveNoteCache({ platform, userId, sessionId, note }) {
    try {
        const now = moment();
        await NoteCache.create({ sessionId, note, ttl: now.unix() + 3600 });
        return { successful: true, returnMessage: 'Note cache saved' };
    } catch (e) {
        return handleApiError(e, platform, 'saveNoteCache', { userId, sessionId, note });
    }
}

exports.createCallLog = createCallLog;
exports.updateCallLog = updateCallLog;
exports.createMessageLog = createMessageLog;
exports.getMessageLog = getMessageLog;
exports.getCallLog = getCallLog;
exports.saveNoteCache = saveNoteCache;
exports.handleAsyncPluginCallback = handleAsyncPluginCallback;

export {};
