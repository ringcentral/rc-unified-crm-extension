import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express, RequestHandler } from 'express';

const platform = 'pipedrive';
const providerHost = 'pipedrive.joint.test';
const providerAccessToken = 'joint-debug-pipedrive-access';
const accountId = 'e2e-account';
const userId = '12345-pipedrive-joint';
const userNumber = '+16505550200';
const hashedExtensionId = 'e2e-hashed-extension';
const contactId = 101;
const contactName = 'E2E Caller';
const contactNumber = '+16505550100';

type CallLogRequest = {
    method: 'GET' | 'POST' | 'PATCH';
    path: '/callLog';
    status: number;
    sessionId?: string;
    telephonySessionId?: string;
    successful?: boolean;
    logId?: string;
};

type ActivityOperation = {
    method: 'POST' | 'PATCH';
    id: string;
    note: string;
    activityType?: string;
};

type PipedriveActivity = {
    id: number;
    subject: string;
    note: string;
    duration?: string;
    type?: string;
};

type CallLogRecord = { id: string; sessionId: string; thirdPartyLogId: string };
type ParentMessage = { type: 'snapshot'; requestId: string } | { type: 'shutdown' };

function setTestEnvironment() {
    const systemVariables = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']);
    for (const variable of Object.keys(process.env)) {
        if (!systemVariables.has(variable.toUpperCase())) {
            delete process.env[variable];
        }
    }
    Object.assign(process.env, {
        NODE_ENV: 'test',
        AC_DATABASE_URL: 'sqlite:///:memory:',
        APP_SERVER_SECRET_KEY: randomBytes(32).toString('hex'),
        OAUTH_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        HASH_KEY: 'joint-debug-test-only',
        PIPEDRIVE_CLIENT_ID: 'joint-debug-client',
        PIPEDRIVE_CLIENT_SECRET: 'joint-debug-secret',
        PIPEDRIVE_ACCESS_TOKEN_URI: `https://${providerHost}/oauth/token`,
    });
}

function mockPipedrive(operations: ActivityOperation[]) {
    const nock: typeof import('nock') = require('nock');
    nock.disableNetConnect();
    nock.enableNetConnect(/^127\.0\.0\.1(?::\d+)?$/);

    const activities = new Map<number, PipedriveActivity>();
    const relatedObjects = { person: { [contactId]: { name: contactName } } };
    const provider = nock(`https://${providerHost}`)
        .persist()
        .defaultReplyHeaders({
            'x-ratelimit-remaining': '99',
            'x-ratelimit-limit': '100',
            'x-ratelimit-reset': '60',
        });

    function saveActivity(method: ActivityOperation['method'], id: number, body: unknown) {
        const changes = body as Partial<PipedriveActivity>;
        const activity = { ...activities.get(id), ...changes, id };
        activities.set(id, activity);
        // Publish the agent note separately from the composed body, which can contain recording URLs.
        const note = activity.note?.split('<b>Agent notes</b>')[1]?.split('<b>Call details</b>')[0]
            ?.replace(/<br\s*\/?>/gi, '\n').trim() ?? '';
        operations.push({ method, id: String(id), note, activityType: changes.type });
        return activity;
    }

    provider.get('/api/v2/persons/search')
        .query({ term: '6505550100', fields: 'phone' })
        .reply(200, {
            data: {
                items: [{
                    item: { id: contactId, name: contactName, phone: [contactNumber], update_time: '2026-01-02T03:04:05Z' },
                }],
            },
        });
    provider.get('/api/v2/deals').query({ person_id: String(contactId), status: 'open' }).reply(200, { data: [] });
    provider.get('/v1/leads').query({ person_id: String(contactId) }).reply(200, { data: [] });
    provider.get(`/api/v2/persons/${contactId}`).reply(200, { data: { org_id: 201 } });
    provider.get('/v1/activityTypes').reply(200, {
        data: [
            { name: 'Call', key_string: 'call', active_flag: true },
            { name: 'Task', key_string: 'task', active_flag: true },
        ],
    });
    provider.post('/api/v2/activities').matchHeader('authorization', `Bearer ${providerAccessToken}`).reply(201, (_path, body) => {
        const activity = saveActivity('POST', 401 + activities.size, body);
        return { data: { id: activity.id } };
    });
    provider.get(/^\/api\/v2\/activities\/\d+$/).reply((path) => {
        const activity = activities.get(Number(path.split('/').pop()));
        return activity ? [200, { data: activity, related_objects: relatedObjects }] : [404, {}];
    });
    provider.patch(/^\/api\/v2\/activities\/\d+$/).matchHeader('authorization', `Bearer ${providerAccessToken}`).reply((path, body) => {
        const id = Number(path.split('/').pop());
        if (!activities.has(id)) {
            return [404, {}];
        }
        return [200, { data: { id: saveActivity('PATCH', id, body).id } }];
    });
}

function observeCallLogs(requests: CallLogRequest[]): RequestHandler {
    return (request, response, next) => {
        const method = request.method;
        if (request.path === '/callLog' && (method === 'GET' || method === 'POST' || method === 'PATCH')) {
            const attempt: CallLogRequest = { method, path: '/callLog', status: 0 };
            requests.push(attempt);
            const sendJson = response.json.bind(response);
            response.json = (body) => {
                attempt.successful = body?.successful;
                const id = body?.logId ?? body?.logs?.find((log) => log.matched)?.logId;
                if (id !== undefined && id !== null) {
                    attempt.logId = String(id);
                }
                return sendJson(body);
            };
            response.once('finish', () => {
                attempt.status = response.statusCode;
                const input = method === 'POST' ? request.body?.logInfo : request.body;
                const sessionId = input?.sessionId ?? request.query.sessionIds;
                if (typeof sessionId === 'string') {
                    attempt.sessionId = sessionId;
                }
                if (typeof input?.telephonySessionId === 'string') {
                    attempt.telephonySessionId = input.telephonySessionId;
                }
            });
        }
        next();
    };
}

function closeServer(server: Server) {
    return new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
    });
}

async function run() {
    setTestEnvironment();
    const requests: CallLogRequest[] = [];
    const activities: ActivityOperation[] = [];
    mockPipedrive(activities);

    const express: typeof import('express') = require('express');
    const { getServer }: { getServer: () => Express } = require('../../../src/index');
    const { UserModel } = require('@app-connect/core/models/userModel');
    const { AdminConfigModel } = require('@app-connect/core/models/adminConfigModel');
    const { CallLogModel } = require('@app-connect/core/models/callLogModel');
    const { sequelize } = require('@app-connect/core/models/sequelize');
    const { generateJwt } = require('@app-connect/core/lib/jwt');
    const { isEncryptedCredential } = require('@app-connect/core/lib/tokenEncryption');
    const { getHashValue } = require('@app-connect/core/lib/util');

    const server = express().use(observeCallLogs(requests)).use(getServer()).listen(0, '127.0.0.1');
    let stopping = false;
    async function stop() {
        if (stopping) {
            return;
        }
        stopping = true;
        await closeServer(server).finally(() => sequelize.close()).catch(() => {
            process.exitCode = 1;
        });
        if (process.connected) {
            process.disconnect();
        }
    }

    process.once('disconnect', () => void stop());
    let startupStage = 'binding the loopback listener';
    try {
        await once(server, 'listening');
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        startupStage = 'checking /isAlive';
        const health = await fetch(`${origin}/isAlive`, { signal: AbortSignal.timeout(15_000) });
        if (!health.ok) {
            startupStage += ` (HTTP ${health.status})`;
            throw new Error('Joint debug server health check failed');
        }
        startupStage = 'seeding the test user and signing its JWT';
        await UserModel.create({
            id: userId,
            platform,
            hostname: providerHost,
            rcAccountId: accountId,
            rcUserNumber: userNumber,
            accessToken: providerAccessToken,
            refreshToken: 'joint-debug-pipedrive-refresh',
            tokenExpiry: new Date(Date.now() + 60 * 60 * 1000),
            timezoneOffset: '+00:00',
            platformAdditionalInfo: {},
            // Keep the popup's settings refresh consistent with the seed in the extension.
            userSettings: {
                autoLogCall: { value: true },
                allowExtensionNumberLogging: { value: true },
            },
            hashedRcExtensionId: hashedExtensionId,
        });
        startupStage = 'checking that seeded Pipedrive tokens are stored encrypted';
        const stored = await UserModel.findByPk(userId, {
            attributes: ['accessToken', 'refreshToken'],
            raw: true,
        });
        if (!stored || !isEncryptedCredential(stored.accessToken) || !isEncryptedCredential(stored.refreshToken)) {
            throw new Error('Joint Server stored Pipedrive tokens without encryption');
        }
        const pipedriveCallActivityType = process.argv[2];
        if (pipedriveCallActivityType) {
            startupStage = 'seeding the Pipedrive activity type setting';
            await AdminConfigModel.create({
                id: getHashValue(accountId, process.env.HASH_KEY),
                userSettings: { pipedriveCallActivityType: { value: pipedriveCallActivityType } },
            });
        }
        const token = generateJwt({ id: userId, platform, rcUserNumber: userNumber });
        process.on('message', async (message: ParentMessage) => {
            if (message?.type === 'shutdown') {
                await stop();
            } else if (message?.type === 'snapshot' && process.connected) {
                const { requestId } = message;
                try {
                    const rows: CallLogRecord[] = await CallLogModel.findAll({
                        attributes: ['id', 'sessionId', 'thirdPartyLogId'],
                        where: { userId },
                        order: [['sessionId', 'ASC'], ['id', 'ASC']],
                        raw: true,
                    });
                    process.send({
                        type: 'snapshot',
                        requestId,
                        snapshot: {
                            requests: requests.filter(({ status }) => status !== 0),
                            activities,
                            records: rows.map(({ id, sessionId, thirdPartyLogId }) => ({
                                sessionId, telephonySessionId: id, logId: thirdPartyLogId,
                            })),
                        },
                    });
                } catch {
                    if (process.connected) {
                        process.send({ type: 'error', requestId, message: 'Unable to read the joint debug snapshot' });
                    }
                }
            }
        });
        process.send({ type: 'ready', origin, token, platform, accountId, hashedExtensionId });
    } catch (error) {
        if (process.connected) {
            await new Promise<void>((resolve) => {
                process.send({ type: 'error', message: `Joint Server failed while ${startupStage}.` }, () => resolve());
            });
        }
        await stop();
        throw error;
    }
}

if (process.send) {
    void run().catch((error) => {
        console.error('Joint debug server startup failed', { name: error?.name, code: error?.code });
        process.exitCode = 1;
        if (process.connected) {
            process.disconnect();
        }
    });
} else {
    console.error('The joint debug server requires a Node IPC parent process.');
    process.exitCode = 1;
}
