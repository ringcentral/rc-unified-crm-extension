// @ts-check

const {
    createCoreApp,
    connectorRegistry,
    proxyConnector
} = /** @type {any} */ (require('@app-connect/core'));
const path = require('path');
const { UserModel } = /** @type {any} */ (require('@app-connect/core/models/userModel'));
const jwt = /** @type {any} */ (require('@app-connect/core/lib/jwt'));
const axios = /** @type {any} */ (require('axios'));
const bullhorn = /** @type {any} */ (require('./connectors/bullhorn'));
const clio = /** @type {any} */ (require('./connectors/clio'));
const drivecentric = require('./connectors/drivecentric');
const googleSheets = /** @type {any} */ (require('./connectors/googleSheets'));
const insightly = /** @type {any} */ (require('./connectors/insightly'));
const netsuite = /** @type {any} */ (require('./connectors/netsuite'));
const pipedrive = /** @type {any} */ (require('./connectors/pipedrive'));
const redtail = /** @type {any} */ (require('./connectors/redtail'));
const vinsolutions = /** @type {any} */ (require('./connectors/vinsolutions'));
const googleSheetsExtra = /** @type {any} */ (require('./connectors/googleSheets/extra'));
const logger = /** @type {any} */ (require('@app-connect/core/lib/logger'));
const adminCore = /** @type {any} */ (require('@app-connect/core/handlers/admin'));
const allCapPlugin = /** @type {any} */ (require('./plugins/allCapPlugin'));
const supportAuth = /** @type {any} */ (require('./support/auth'));
const supportCrm = /** @type {any} */ (require('./support/crm'));

/**
 * Log internal failures without serializing request credentials back to clients.
 * Axios errors can include Authorization headers and request bodies in `config`.
 *
 * @param {any} res
 * @param {unknown} error
 * @param {string} message
 * @returns {any}
 */
function sendInternalServerError(res, error, message) {
    const safeError = /** @type {any} */ (error);
    logger.error(message, {
        message: safeError?.message,
        stack: safeError?.stack,
        status: safeError?.response?.status
    });
    return res.status(500).json({ error: 'Internal server error' });
}

// Register connectors
const connectorManifest = require('./connectors/manifest.json');
connectorManifest.platforms.drivecentric = require('./connectors/drivecentric/manifest.json');
connectorRegistry.setDefaultManifest(connectorManifest);
connectorRegistry.setReleaseNotes(require('./releaseNotes.json'));

connectorRegistry.registerConnector('bullhorn', bullhorn);
connectorRegistry.registerConnector('clio', clio);
connectorRegistry.registerConnector('drivecentric', drivecentric, connectorManifest);
connectorRegistry.registerConnector('googleSheets', googleSheets);
connectorRegistry.registerConnector('insightly', insightly);
connectorRegistry.registerConnector('netsuite', netsuite);
connectorRegistry.registerConnector('pipedrive', pipedrive);
connectorRegistry.registerConnector('redtail', redtail);
connectorRegistry.registerConnector('vinsolutions', vinsolutions);
connectorRegistry.registerConnector('proxy', proxyConnector);

const driveCentricPlatformId = process.env.DRIVECENTRIC_PLATFORM_ID?.trim();
if (driveCentricPlatformId && driveCentricPlatformId !== 'drivecentric') {
    if (driveCentricPlatformId === 'default' || connectorRegistry.isRegistered(driveCentricPlatformId)) {
        throw new Error('DRIVECENTRIC_PLATFORM_ID must be a distinct connector identifier.');
    }
    connectorRegistry.registerConnector(driveCentricPlatformId, drivecentric, {
        ...connectorManifest,
        platforms: {
            [driveCentricPlatformId]: { ...connectorManifest.platforms.drivecentric, name: driveCentricPlatformId }
        }
    });
}

// Create Express app with core functionality
const app = createCoreApp();

// Add custom routes for specific connectors
// Google Sheets specific routes
app.get('/googleSheets/filePicker', async function (req, res) {
    try {
        const jwtToken = req.query.token;
        if (jwtToken) {
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                res.status(400).send();
                return;
            }
            const fileContent = await googleSheetsExtra.renderPickerFile({ user });
            res.send(fileContent);
        } else {
            res.status(400).send('Please go to Settings and authorize CRM platform');
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error getting file picker');
    }
});

app.post('/googleSheets/sheet', async function (req, res) {
    try {
        const jwtToken = req.query.jwtToken;
        if (jwtToken) {
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                res.status(400).send();
                return;
            }
            const { successful, sheetName, sheetUrl } = await googleSheetsExtra.createNewSheet({ user, data: req.body });
            if (successful) {
                res.status(200).send({
                    name: sheetName,
                    url: sheetUrl
                });
                return;
            }
            else {
                res.status(500).send('Failed to create new sheet');
                return;
            }
        }
        else {
            res.status(400).send('Please go to Settings and authorize CRM platform');
            return;
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error creating new sheet');
    }
});

app.delete('/googleSheets/sheet', async function (req, res) {
    try {
        const jwtToken = req.query.jwtToken;
        if (jwtToken) {
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                res.status(400).send();
                return;
            }
            await googleSheetsExtra.removeSheet({ user });
            res.status(200).send('Sheet removed');
        }
        else {
            res.status(400).send('Please go to Settings and authorize CRM platform');
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error removing sheet');
    }
});

app.post('/googleSheets/selectedSheet', async function (req, res) {
    const authHeader = `Bearer ${req.body.accessToken}`;
    const response = await axios.get(`https://www.googleapis.com/oauth2/v3/userinfo`, {
        headers: {
            Authorization: authHeader
        }
    });
    const data = response?.data;
    const user = await UserModel.findByPk(`${data?.sub}-googleSheets`);
    if (!user) {
        res.status(400).send('User not found');
        return;
    }
    await googleSheetsExtra.updateSelectedSheet({ user, data: req.body });

    res.status(200).send({ message: 'Sheet selected', Id: req.body.field });
});

// Google Sheets admin routes
app.get('/admin/googleSheets/filePicker', async function (req, res) {
    try {
        const jwtToken = req.query.jwtToken;
        if (jwtToken) {
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                res.status(400).send('User not found');
                return;
            }
            const fileContent = await googleSheetsExtra.renderAdminPickerFile({ user, rcAccessToken: req.query.rcAccessToken });
            res.send(fileContent);
        } else {
            res.status(400).send('Please authorize admin access');
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error getting admin Google Sheets file picker');
    }
});

app.post('/admin/googleSheets/sheet', async function (req, res) {
    try {
        const jwtToken = req.query.jwtToken;
        if (jwtToken) {
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                res.status(400).send('User not found');
                return;
            }
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: req.query.rcAccessToken });
            if (isValidated) {
                const { successful, sheetName, sheetUrl } = await googleSheetsExtra.createNewSheet({ user, data: req.body });
                if (successful) {
                    // Store admin configuration
                    await googleSheetsExtra.setAdminGoogleSheetsConfig({
                        rcAccountId,
                        sheetName,
                        sheetUrl,
                        customizable: req.body.customizable || false
                    });
                    res.status(200).send({
                        name: sheetName,
                        url: sheetUrl
                    });
                } else {
                    res.status(500).send('Failed to create new sheet');
                }
            } else {
                res.status(403).send('Admin validation failed');
            }
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error creating admin Google Sheet');
    }
});

app.post('/admin/googleSheets/selectedSheet', async function (req, res) {
    try {
        const authHeader = `Bearer ${req.body.accessToken}`;
        const response = await axios.get(`https://www.googleapis.com/oauth2/v3/userinfo`, {
            headers: {
                Authorization: authHeader
            }
        });
        const data = response?.data;
        const user = await UserModel.findByPk(`${data?.sub}-googleSheets`);
        if (!user) {
            res.status(400).send('User not found');
            return;
        }
        const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: req.query.rcAccessToken });
        if (isValidated) {
            const { successful, sheetName, sheetUrl } = await googleSheetsExtra.updateSelectedSheet({ user, data: req.body });
            if (successful) {
                // Store admin configuration
                await googleSheetsExtra.setAdminGoogleSheetsConfig({
                    rcAccountId,
                    sheetName,
                    sheetUrl,
                    customizable: req.body.customizable || false
                });
                res.status(200).send({ message: 'Admin sheet configuration saved', Id: req.body.field });
            } else {
                res.status(500).send('Failed to configure sheet');
            }
        } else {
            res.status(403).send('Admin validation failed');
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error selecting admin Google Sheet');
    }
});

app.get('/admin/googleSheets/config', async function (req, res) {
    try {
        const jwtToken = req.query.jwtToken;
        if (jwtToken) {
            const unAuthData = jwt.decodeJwt(jwtToken);
            const user = await UserModel.findByPk(unAuthData?.id);
            if (!user) {
                res.status(400).send('User not found');
                return;
            }
            const { isValidated, rcAccountId } = await adminCore.validateAdminRole({ rcAccessToken: req.query.rcAccessToken });
            if (isValidated) {
                const config = await googleSheetsExtra.getAdminGoogleSheetsConfig({ rcAccountId });
                res.status(200).send(config);
            } else {
                res.status(403).send('Admin validation failed');
            }
        } else {
            res.status(400).send('Please authorize admin access');
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error getting admin Google Sheets config');
    }
});

// Pipedrive specific routes
app.get('/pipedrive-redirect', function (req, res) {
    try {
        res.sendFile(path.join(__dirname, 'connectors/pipedrive/redirect.html'));
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error getting Pipedrive redirect');
    }
});

app.delete('/pipedrive-redirect', async function (req, res) {
    try {
        const basicAuthHeader = Buffer.from(`${process.env.PIPEDRIVE_CLIENT_ID}:${process.env.PIPEDRIVE_CLIENT_SECRET}`).toString('base64');
        if (`Basic ${basicAuthHeader}` === req.get('authorization')) {
            // Pipedrive's uninstall webhook sends its numeric user id, while our primary key is the
            // string `${id}-pipedrive` (see connectors/pipedrive getUserInfo). Comparing the raw
            // integer against the varchar column throws "operator does not exist: character
            // varying = integer", so normalize to the stored key first.
            if (req.body.user_id === undefined || req.body.user_id === null || req.body.user_id === '') {
                res.status(400).send('Missing user_id');
                return;
            }
            const rawUserId = String(req.body.user_id);
            const candidateIds = rawUserId.endsWith('-pipedrive') ? [rawUserId] : [rawUserId, `${rawUserId}-pipedrive`];

            // Find the user to get refresh token for revocation
            let user = null;
            for (const candidateId of candidateIds) {
                user = await UserModel.findByPk(candidateId);
                if (user) {
                    break;
                }
            }
            if (user) {
                const platformModule = /** @type {any} */ (require(`./connectors/pipedrive`));
                await platformModule.unAuthorize({ user });
            }
            res.status(200).send('User disconnected');
        } else {
            res.status(401).send('Unauthorized');
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error removing Pipedrive redirect');
    }
});

app.get('/plugin/licenseStatus/:pluginId', async function (req, res) {
    try {
        const jwtToken = req.query.jwtToken;
        const decodedToken = jwt.decodeJwt(jwtToken);
        if (!decodedToken?.id) {
            res.status(401).send('Invalid or expired token');
            return;
        }
        const { id: userId, platform } = decodedToken;
        const user = await UserModel.findByPk(userId);
        if (!user) {
            res.status(400).send('User not found');
            return;
        }
        const pluginId = req.params.pluginId;
        switch (pluginId) {
            case 'allCap':
                res.status(200).send({
                    licenseStatus: true,
                    licenseStatusDescription: 'License: Basic'
                });
                break;
            default:
                res.status(400).send('Unknown plugin');
                return;
        }
    }
    catch (e) {
        sendInternalServerError(res, e, 'Error getting plugin license status');
    }
});

app.post('/plugin/:pluginId', async function (req, res) {
    try {
        const jwtToken = req.query.jwtToken;
        const decodedToken = jwt.decodeJwt(jwtToken);
        if (!decodedToken?.id) {
            res.status(401).send('Invalid or expired token');
            return;
        }
        const { id: userId, platform } = decodedToken;
        const user = await UserModel.findByPk(userId);
        if (!user) {
            res.status(400).send('User not found');
            return;
        }
        let result;
        switch (req.params.pluginId) {
            case 'all_cap':
                result = allCapPlugin.allCap({ user, data: req.body.data });
                break;
            default:
                res.status(400).send('Unknown plugin');
                return;
        }

        res.status(200).json(result);
    }
    catch (e) {
        console.log(e.stack);
        res.status(400).send();
    }
});

// Support console routes. Every /support/* route must go through requireSupportUser.
app.get('/support/session', supportAuth.requireSupportUser, function (req, res) {
    res.status(200).json(req.supportUser);
});

/**
 * @param {any} res
 * @param {unknown} error
 * @param {string} message
 */
function sendSupportCrmError(res, error, message) {
    if (error instanceof supportCrm.SupportCrmError) {
        return res.status(/** @type {any} */(error).status).json({ error: /** @type {any} */ (error).message });
    }
    return sendInternalServerError(res, error, message);
}

app.get('/support/crm/:platform/integrations', supportAuth.requireSupportUser, async function (req, res) {
    try {
        res.status(200).json(await supportCrm.listIntegrations(req.params.platform));
    }
    catch (e) {
        sendSupportCrmError(res, e, 'Error listing Support console CRM integrations');
    }
});

app.get('/support/crm/:platform/integrations/:id/users', supportAuth.requireSupportUser, async function (req, res) {
    try {
        res.status(200).json(await supportCrm.listUsers(req.params.platform, req.params.id));
    }
    catch (e) {
        sendSupportCrmError(res, e, 'Error listing Support console CRM integration users');
    }
});

app.post('/support/crm/:platform/integrations/:id/remove',supportAuth.requireSupportUser, async function (req, res) {
    try {
        res.status(200).json(await supportCrm.removeIntegration({
            platform: req.params.platform,
            integrationId: req.params.id,
            supportUser: req.supportUser,
            services: req.body?.services,
            confirmAllowlisted: req.body?.confirmAllowlisted === true,
        }));
    }
    catch (e) {
        sendSupportCrmError(res, e, 'Error removing Support console CRM integration');
    }
});

app.get('/support/crm/:platform/history', supportAuth.requireSupportUser, async function (req, res) {
    try {
        res.status(200).json(await supportCrm.getHistory(req.params.platform));
    }
    catch (e) {
        sendSupportCrmError(res, e, 'Error reading Support console CRM history');
    }
});

app.get('/support/crm/:platform/allowlist', supportAuth.requireSupportUser, async function (req, res) {
    try {
        res.status(200).json(await supportCrm.listAllowlist(req.params.platform));
    }
    catch (e) {
        sendSupportCrmError(res, e, 'Error reading Support console CRM allowlist');
    }
});

app.put('/support/crm/:platform/allowlist/:id', supportAuth.requireSupportUser, async function (req, res) {
    try {
        res.status(200).json(await supportCrm.upsertAllowlistEntry({
            platform: req.params.platform,
            integrationId: req.params.id,
            note: req.body?.note,
            supportUser: req.supportUser,
        }));
    }
    catch (e) {
        sendSupportCrmError(res, e, 'Error updating Support console CRM allowlist');
    }
});

app.delete('/support/crm/:platform/allowlist/:id', supportAuth.requireSupportUser, async function (req, res) {
    try {
        await supportCrm.deleteAllowlistEntry({ platform: req.params.platform, integrationId: req.params.id, supportUser: req.supportUser });
        res.status(204).send();
    }
    catch (e) {
        sendSupportCrmError(res, e, 'Error removing Support console CRM allowlist entry');
    }
});

exports.getServer = function getServer() {
    return app;
}

export { };
