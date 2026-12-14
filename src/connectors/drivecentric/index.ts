const axios = require('axios');
const { createHash } = require('crypto');
const { parsePhoneNumber } = require('awesome-phonenumber');
const { CacheModel } = require('@app-connect/core/models/cacheModel');
const { UserModel } = require('@app-connect/core/models/userModel');
const { AdminConfigModel } = require('@app-connect/core/models/adminConfigModel');
const jwt = require('@app-connect/core/lib/jwt');
const { LOG_DETAILS_FORMAT_TYPE } = require('@app-connect/core/lib/constants');
const { composeCallLog } = require('@app-connect/core/lib/callLogComposer');
const { escapeHtml } = require('@app-connect/core/lib/sharedSMSComposer');

const CONNECTED = 'drivecentric-connected';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECENT_CUSTOMER_TTL_MS = 10 * 60 * 1000;
const NOTE_DESCRIPTION_LIMIT = 1000;
const CALL_RESULTS = ['Undefined', 'PhoneConversation', 'PhoneLeftVoicemail', 'PhoneLeftNoVoicemail',
    'AppointmentSet', 'PhoneNoAnswer', 'BadPhoneNumber', 'Other'];
const CALL_DETAIL_SETTINGS = {
    'Note': 'addCallLogNote',
    'Agent notes': 'addCallLogNote',
    'Session Id': 'addCallSessionId',
    'RingCentral user name': 'addRingCentralUserName',
    'RingCentral number and extension': 'addRingCentralNumber',
    'Summary': 'addCallLogSubject',
    'Contact Number': 'addCallLogContactNumber',
    'Date/Time': 'addCallLogDateTime',
    'Duration': 'addCallLogDuration',
    'Result': 'addCallLogResult',
    'Disposition': 'addRingCXDisposition',
    'Queue': 'addRingCXQueueOrCampaign',
    'Campaign': 'addRingCXQueueOrCampaign',
    'Call recording link': 'addCallLogRecording',
    'Voicemail recording link': 'addCallLogRecording',
    'AI Note': 'addCallLogAiNote',
    'Transcript': 'addCallLogTranscript',
    'Call journey': 'addCallLogLegs',
    'ACE transcript': 'addCallLogRingSenseRecordingTranscript',
    'ACE summary': 'addCallLogRingSenseRecordingSummary',
    'Call score': 'addCallLogRingSenseRecordingAIScore',
    'ACE bulleted summary': 'addCallLogRingSenseRecordingBulletedSummary',
    'ACE recording link': 'addCallLogRingSenseRecordingLink'
};
const MULTILINE_CALL_DETAILS = ['AI Note', 'Transcript', 'ACE transcript', 'ACE summary', 'ACE bulleted summary', 'Call journey'];
const OPT_IN_CALL_DETAILS = ['addCallSessionId', 'addRingCentralUserName', 'addRingCentralNumber',
    'addCallLogContactNumber', 'addRingCXDisposition', 'addRingCXQueueOrCampaign'];
let token: { value: string; expires: number; key: string } | undefined;
let tokenRequest: { key: string; promise: Promise<string> } | undefined;

function getAuthType() { return 'apiKey'; }
function getBasicAuth() { return ''; }
function getLogFormatType() { return LOG_DETAILS_FORMAT_TYPE.PLAIN_TEXT; }

function apiBase() {
    const base = new URL(process.env.DRIVECENTRIC_API_BASE_URL || 'https://preprod-partnerapigateway.drivecentric.io');
    if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash
        || !base.hostname.endsWith('.drivecentric.io')) {
        throw new Error('DRIVECENTRIC_API_BASE_URL must be an HTTPS DriveCentric API origin.');
    }
    return base.origin;
}

function getOauthInfo() {
    const clientId = process.env.DRIVECENTRIC_CLIENT_ID;
    const clientSecret = process.env.DRIVECENTRIC_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new Error('DriveCentric partner credentials are not configured on the server.');
    return { clientId, clientSecret, accessTokenUri: `${apiBase()}/api/authentication/token` };
}

function hash(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

async function accessToken() {
    const credentials = getOauthInfo();
    const key = hash(credentials);
    if (token?.key === key && token.expires > Date.now() + 60000) return token.value;
    if (tokenRequest?.key === key) return tokenRequest.promise;
    const promise = (async () => {
        const response = await axios.post(credentials.accessTokenUri, {
            clientId: credentials.clientId, clientSecret: credentials.clientSecret
        }, { params: { 'api-version': '2' }, timeout: 15000 });
        const data = response.data;
        if (!data?.idToken || !(Number(data.expiresInSeconds) > 0)) throw new Error('DriveCentric returned an invalid token response.');
        token = { value: data.idToken, expires: Date.now() + Number(data.expiresInSeconds) * 1000, key };
        return token.value;
    })();
    tokenRequest = { key, promise };
    try { return await promise; }
    finally { if (tokenRequest?.promise === promise) tokenRequest = undefined; }
}

function guid(value, label) {
    if (typeof value !== 'string' || !GUID.test(value) || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(value)) {
        throw new Error(`${label} must be a non-empty GUID.`);
    }
    return value.toLowerCase();
}

function storeId(user) { return guid(user.platformAdditionalInfo?.storeId, 'Store ID'); }

async function request(user, method, path, data?, params = {}) {
    // No automatic POST retry: SMS and notes have no server-side idempotency guarantee.
    const bearer = await accessToken();
    try {
        return await axios({
            method, url: `${apiBase()}/api/stores/${storeId(user)}${path}`,
            headers: { Authorization: `Bearer ${bearer}` },
            params: { ...params, 'api-version': '2' }, data, timeout: 20000
        });
    } catch (error) {
        if (error.response?.status === 401 && token?.value === bearer) token = undefined;
        throw error;
    }
}

function tracking(response) {
    return {
        ratelimitRemaining: response.headers?.['x-ratelimit-remaining'],
        ratelimitAmount: response.headers?.['x-ratelimit-limit'],
        ratelimitReset: response.headers?.['x-ratelimit-reset']
    };
}

function feedback(message, messageType = 'success') { return { message, messageType, ttl: 3000 }; }

async function pages(user, path, property, params = {}) {
    const entries: any[] = [];
    let extraDataTracking = {};
    for (let offset = 0; ; offset += 50) {
        const response = await request(user, 'GET', path, undefined, { ...params, offset });
        const batch = response.data?.[property];
        if (!Array.isArray(batch)) throw new Error('DriveCentric returned an invalid paginated response.');
        entries.push(...batch);
        extraDataTracking = tracking(response);
        if (batch.length < 50) return { entries, extraDataTracking };
        if (offset >= 49950) throw new Error('DriveCentric pagination exceeded the supported result size. Narrow the search.');
    }
}

function userId(entry) {
    // The API exposes IDs through identifiers, not a top-level user.id.
    const ids = (entry.identifiers || []).filter(identifier =>
        ['crm', 'crmid'].includes(String(identifier.type).toLowerCase())
        && GUID.test(identifier.value || '')).map(identifier => identifier.value.toLowerCase());
    const unique = [...new Set(ids)];
    if (unique.length !== 1) throw new Error('DriveCentric user has no unambiguous CRM GUID identifier.');
    return guid(unique[0], 'CRM user ID');
}

async function getUserList({ user }) {
    const { entries } = await pages(user, '/user/list', 'data', { showInactive: false });
    return entries.map(entry => ({ id: userId(entry), name: [entry.firstName, entry.lastName].filter(Boolean).join(' '), email: entry.email || '' }));
}

async function getManagedAuthOptions({ fieldConst, accountValues }) {
    if (fieldConst !== 'crmUserId' || !accountValues?.storeId) return [];
    const users = await getUserList({ user: { platformAdditionalInfo: { storeId: accountValues.storeId } } });
    return users.map(entry => ({ value: entry.id, label: entry.email ? `${entry.name} (${entry.email})` : entry.name }));
}

async function getUserInfo({ additionalInfo, platform = 'drivecentric' }) {
    try {
        const store = guid(additionalInfo?.storeId, 'Store ID');
        const selectedId = guid(additionalInfo?.crmUserId, 'CRM user ID');
        const user = { platformAdditionalInfo: { storeId: store } };
        const { entries } = await pages(user, '/user/search', 'data', { crmId: selectedId, showInactive: false });
        const entry = entries.find(item => userId(item) === selectedId);
        if (!entry) throw new Error('The selected CRM user was not found in this store.');
        return {
            successful: true,
            platformUserInfo: {
                id: `${store}-${selectedId}-${platform}`,
                name: [entry.firstName, entry.lastName].filter(Boolean).join(' ') || entry.email || selectedId,
                platformAdditionalInfo: { storeId: store, crmUserId: selectedId },
                overridingApiKey: CONNECTED
            },
            returnMessage: feedback('Connected to DriveCentric.')
        };
    } catch {
        return { successful: false, returnMessage: feedback('Could not connect to DriveCentric. Check the store ID, CRM user ID, partner credentials and API permissions.', 'warning') };
    }
}

async function unAuthorize({ user }) {
    user.accessToken = '';
    user.refreshToken = '';
    await user.save();
    return { returnMessage: feedback('Logged out of DriveCentric.') };
}

function contact(entry, phoneNumber?) {
    return {
        id: guid(entry.id, 'CRM customer ID'),
        name: [entry.firstName, entry.middleName, entry.lastName].filter(Boolean).join(' ') || entry.companyName || 'Customer',
        phone: phoneNumber || entry.phones?.[0]?.value || '',
        type: 'contact', organization: entry.companyName || '',
        additionalInfo: { deals: entry.deal ? [entry.deal] : [], communicationPreference: entry.communicationPreference }
    };
}

function parsePhone(value) {
    return parsePhoneNumber(String(value || '').trim(), { regionCode: 'US' });
}

function phone(value, format: 'e164' | 'significant' = 'e164') {
    const parsed = parsePhone(value);
    if (!parsed.valid) throw new Error('A valid phone number is required.');
    return parsed.number[format];
}

function tenDigitPhone(value) {
    const parsed = parsePhone(value);
    if (parsed.valid && parsed.countryCode === 1 && /^\d{10}$/.test(parsed.number.significant)) {
        return parsed.number.significant;
    }
}

async function searchContacts(user, params, phoneNumber?) {
    const result = await pages(user, '/customers', 'customers', params);
    return {
        successful: true, matchedContactInfo: [...new Map(result.entries.map(entry => [entry.id, contact(entry, phoneNumber)])).values()],
        extraDataTracking: result.extraDataTracking
    };
}

async function findContact({ user, phoneNumber, isExtension }) {
    if (isExtension === true || isExtension === 'true') return { successful: true, matchedContactInfo: [] };
    const result = await searchContacts(user, { phone: phone(phoneNumber, 'significant') }, phoneNumber);
    if (result.matchedContactInfo.length > 0) return result;
    return {
        ...result,
        matchedContactInfo: [{ id: 'createNewContact', name: 'Create new contact...', isNewContact: true }]
    };
}

async function findContactWithName({ user, name }) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return { successful: true, matchedContactInfo: [] };
    return searchContacts(user, { firstName: parts[0], ...(parts.length > 1 ? { lastName: parts.slice(1).join(' ') } : {}) });
}

async function createContact({ user, phoneNumber, newContactName }) {
    const parts = String(newContactName || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) throw new Error('DriveCentric individual customers require a first and last name.');
    const customerPhoneNumber = tenDigitPhone(phoneNumber);
    if (!customerPhoneNumber) throw new Error('DriveCentric customer creation requires a 10-digit North American phone number.');
    const response = await request(user, 'POST', '/customers', { customer: {
        customerType: 'Individual', firstName: parts[0], lastName: parts.slice(1).join(' '),
        phones: [{ value: customerPhoneNumber, type: 'Mobile' }]
    } });
    const customer = response.data?.customer;
    const contactInfo = contact(customer);
    try {
        await CacheModel.upsert({
            id: recordId(user, 'recent-customer', [contactInfo.id, customerPhoneNumber]),
            cacheKey: 'drivecentric-recent-customer', userId: user.id, status: 'saved',
            expiry: new Date(Date.now() + RECENT_CUSTOMER_TTL_MS),
            data: {
                id: contactInfo.id, firstName: customer.firstName || parts[0],
                lastName: customer.lastName || parts.slice(1).join(' '), customerType: customer.customerType || 'Individual',
                middleName: customer.middleName, companyName: customer.companyName
            }
        });
    } catch {
        // DriveCentric already created the customer. The short-lived cache is best effort.
    }
    return { contactInfo, returnMessage: feedback('Customer created in DriveCentric.'), extraDataTracking: tracking(response) };
}

async function assignee({ user, additionalSubmission, hashedAccountId }) {
    const ownId = () => guid(user.platformAdditionalInfo?.crmUserId, 'CRM user ID');
    if (!additionalSubmission?.isAssignedToUser) return ownId();
    if (additionalSubmission.adminAssignedUserToken) {
        try {
            const decoded = jwt.decodeJwt(additionalSubmission.adminAssignedUserToken);
            const assigned = await UserModel.findByPk(decoded.id);
            if (assigned && assigned.platform === user.platform && storeId(assigned) === storeId(user)
                && assigned.rcAccountId === user.rcAccountId) return guid(assigned.platformAdditionalInfo.crmUserId, 'Assigned CRM user ID');
        } catch {
            // Fall back to the admin mapping when the assigned user's token cannot be resolved.
        }
    }
    if (hashedAccountId) {
        const config = await AdminConfigModel.findByPk(hashedAccountId);
        const mapping = config?.userMappings?.find(item => [item.rcExtensionId].flat().map(String)
            .includes(String(additionalSubmission.adminAssignedUserRcId)));
        if (mapping) return guid(mapping.crmUserId, 'Assigned CRM user ID');
    }
    throw new Error('No DriveCentric user mapping was found for the assigned RingCentral user.');
}

function callGuid(user, callLog) {
    const identity = callLog.telephonySessionId || callLog.sessionId || callLog.id;
    if (!identity) throw new Error('A stable RingCentral call/session ID is required.');
    // Deterministic UUID in our connector namespace: all retries/workers reuse one GUID.
    return scopedGuid(user, 'call', String(identity));
}

function scopedGuid(user, kind, identity) {
    const hex = hash([`app-connect-drivecentric-${kind}`, apiBase(), storeId(user), user.rcAccountId, identity]).slice(0, 32).split('');
    hex[12] = '5';
    hex[16] = ((parseInt(hex[16], 16) & 3) | 8).toString(16);
    const value = hex.join('');
    return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function recordId(user, kind, key) { return `drivecentric-${kind}-${hash([apiBase(), storeId(user), user.rcAccountId, key])}`; }

async function snapshot(user, callId) {
    const record = await CacheModel.findByPk(recordId(user, 'call', callId));
    if (!record) throw new Error('DriveCentric call snapshot is unavailable. The Partner API has no call-read endpoint.');
    return record.data;
}

async function saveSnapshot(user, data) {
    await CacheModel.upsert({ id: recordId(user, 'call', data.body.callId), userId: user.id,
        cacheKey: 'drivecentric-call', data, status: 'saved', expiry: null });
}

async function postOnce(user, kind, key, path, body, journal?: { pendingData?: object, readResponse: (data: any) => object }) {
    // Authentication failures happen before reserving a non-idempotent write.
    await accessToken();
    const id = recordId(user, kind, key);
    let record;
    try {
        // Claim by primary key in one write to avoid a read-to-write upgrade on SQLite.
        record = await CacheModel.create({
            id, userId: user.id, cacheKey: `drivecentric-${kind}`, status: 'pending', data: journal?.pendingData ?? {}, expiry: null
        });
    } catch (error) {
        if (error?.name !== 'SequelizeUniqueConstraintError') throw error;
        const existing = await CacheModel.findByPk(id);
        if (existing?.status === 'saved') return { headers: {}, data: existing.data };
        throw new Error(`A previous DriveCentric ${kind} submission is pending or its outcome is unknown. Reconcile it before retrying.`);
    }
    try {
        const response = await request(user, 'POST', path, body);
        if (!journal) {
            await record.update({ status: 'saved' });
            return response;
        }
        const data = journal.readResponse(response.data);
        await record.update({ status: 'saved', data });
        return { ...response, data };
    } catch (error) {
        // Explicit rejections can be retried; timeouts/5xx may have created a record.
        const status = error.response?.status;
        if (status >= 400 && status < 500 && status !== 408) await record.destroy();
        throw error;
    }
}

function resultType(result) {
    if (CALL_RESULTS.includes(result)) return result;
    return ({ 'Call connected': 'PhoneConversation', Accepted: 'PhoneConversation', Connected: 'PhoneConversation',
        'Missed': 'PhoneNoAnswer', 'No Answer': 'PhoneNoAnswer', 'Voicemail': 'PhoneLeftVoicemail',
        'Wrong Number': 'BadPhoneNumber' })[result] || 'Other';
}

function direction(value) {
    const normalized = String(value || '').toLowerCase();
    if (!['inbound', 'outbound'].includes(normalized)) throw new Error('Call/message direction must be Inbound or Outbound.');
    return normalized;
}

function canResolveCallLogContact({ callLog }) {
    return String(callLog?.direction ?? '').toLowerCase() === 'inbound';
}

function identifier(entry, type: 'CrmId' | 'PartnerId') {
    const values = new Set<string>((entry?.identifiers ?? [])
        .filter(item => String(item?.type).toLowerCase() === type.toLowerCase())
        .map(item => typeof item.value === 'string' ? item.value.trim() : '')
        .filter(Boolean));
    if (values.size > 1) throw new Error(`DriveCentric returned ambiguous ${type} values.`);
    return values.values().next().value;
}

function inboundBuyerName(value, lookupPhone: string) {
    const name = String(value ?? '').trim();
    const parts = name && tenDigitPhone(name) !== lookupPhone ? name.split(/\s+/) : [];
    return { firstName: parts[0] || 'Unknown', lastName: parts.slice(1).join(' ') || 'Caller' };
}

async function findSelectedInboundCustomer(user, customerId: string, sourcePhoneNumber: string, name?: string) {
    // A successful create response can precede the customer appearing in search results.
    const recent = await CacheModel.findByPk(recordId(user, 'recent-customer', [customerId, sourcePhoneNumber]));
    if (recent?.status === 'saved' && new Date(recent.expiry).getTime() > Date.now()) {
        return recent.data;
    }

    const [firstName, ...lastName] = String(name ?? '').trim().split(/\s+/);
    if (!firstName || !lastName.length) return;
    const { entries } = await pages(user, '/customers', 'customers', { firstName, lastName: lastName.join(' ') });
    return entries.find(entry => typeof entry.id === 'string' && entry.id.toLowerCase() === customerId
        && entry.phones?.some(phoneEntry => tenDigitPhone(phoneEntry.value) === sourcePhoneNumber));
}

async function resolveInboundDeal({ user, callLog, callId, contactInfo, sourcePhoneNumber }) {
    const suppliedId = contactInfo?.id;
    const chosenId = suppliedId && suppliedId !== '0' && suppliedId !== 'createNewContact'
        ? guid(suppliedId, 'Selected CRM customer ID') : undefined;
    const journal = await CacheModel.findByPk(recordId(user, 'inbound-deal', callId));
    if (journal?.status === 'saved') {
        if (chosenId && journal.data.crmCustomerId !== chosenId) {
            return { returnMessage: feedback('This call is already linked to a different DriveCentric customer.', 'warning') };
        }
        return { ids: journal.data };
    }

    const { entries } = await pages(user, '/customers', 'customers', { phone: sourcePhoneNumber });
    const matches = new Map(entries.map(entry => [guid(entry.id, 'CRM customer ID'), entry]));
    const match = chosenId
        ? matches.get(chosenId) ?? await findSelectedInboundCustomer(user, chosenId, sourcePhoneNumber, contactInfo.name)
        : matches.size === 1 ? matches.values().next().value : undefined;
    if (chosenId && !match) {
        return { returnMessage: feedback('The selected DriveCentric customer did not match the inbound number. Refresh the matches before logging.', 'warning') };
    }
    if (!chosenId && matches.size > 1) {
        return { returnMessage: feedback('Multiple DriveCentric customers match this number. Select the customer before logging.', 'warning') };
    }

    const crmCustomerId = match && guid(match.id, 'CRM customer ID');
    const savedCustomer = crmCustomerId && await CacheModel.findByPk(recordId(user, 'customer-partner-id', crmCustomerId));
    const customerPartnerId = savedCustomer?.data?.customerPartnerId || identifier(match, 'PartnerId')
        || scopedGuid(user, 'customer', crmCustomerId ? ['crm', crmCustomerId] : ['phone', sourcePhoneNumber]);
    const dealPartnerId = scopedGuid(user, 'inbound-deal', callId);
    const buyer = {
        identifiers: [{ type: 'PartnerId', value: customerPartnerId }],
        isPrimaryBuyer: true
    };
    if (crmCustomerId) buyer.identifiers.push({ type: 'CrmId', value: crmCustomerId });
    const firstName = match?.firstName?.trim();
    const lastName = match?.lastName?.trim();
    if (match && (!firstName || !lastName)) {
        return { returnMessage: feedback('Complete the existing buyer’s first and last name in DriveCentric before logging this call.', 'warning') };
    }
    const customer = match ? {
        ...buyer, type: match.customerType === 'Company' || (!match.customerType && match.companyName) ? 'Company' : 'Individual',
        firstName, lastName,
        ...(match.middleName ? { middleName: match.middleName } : {}),
        ...(match.companyName ? { companyName: match.companyName } : {})
    } : {
        ...buyer, type: 'Individual',
        ...inboundBuyerName(contactInfo?.name || callLog.from?.name, sourcePhoneNumber),
        phones: [{ type: 'Mobile', value: sourcePhoneNumber }]
    };
    const response = await postOnce(user, 'inbound-deal', callId, '/deal/upsert', { deal: {
        identifiers: [{ type: 'PartnerId', value: dealPartnerId }],
        source: { type: 'Phone', description: 'RingCentral inbound call' },
        stage: 'Lead', customers: [customer]
    } }, {
        pendingData: { customerPartnerId, dealPartnerId, crmCustomerId },
        readResponse(data) {
            const customers = data?.deal?.customers ?? [];
            const buyer = customers.find(entry => identifier(entry, 'PartnerId') === customerPartnerId)
                ?? (customers.length === 1 && !identifier(customers[0], 'PartnerId') ? customers[0] : undefined);
            const resolvedCustomerId = guid(identifier(buyer, 'CrmId'), 'Returned CRM customer ID');
            if (crmCustomerId && resolvedCustomerId !== crmCustomerId) {
                throw new Error('DriveCentric deal upsert returned a different customer CRM ID.');
            }
            return {
                crmCustomerId: resolvedCustomerId, customerPartnerId, dealPartnerId,
                crmDealId: guid(identifier(data?.deal, 'CrmId'), 'Returned CRM deal ID')
            };
        }
    });
    if (chosenId && response.data.crmCustomerId !== chosenId) {
        return { returnMessage: feedback('This call is already linked to a different DriveCentric customer.', 'warning') };
    }
    return { ids: response.data };
}

function noteHtml(text: string, boldLabels?: RegExp): string {
    const escaped = escapeHtml(text);
    const formatted = boldLabels ? escaped.replace(boldLabels, '<b>$&</b>') : escaped;
    return formatted.replace(/\r\n?|\n/g, '<br/>');
}

function callSummaryHtml(summary: string): string {
    const body = noteHtml(summary, /^- [A-Za-z][A-Za-z0-9 /()-]*:/gm).replace(/\*\*([^*<]+)\*\*/g, '<b>$1</b>');
    return `<b>Call summary</b><br/>${body}`;
}

function visibleCallSummary(user, summary: string): string {
    const disabledLabels = new Set(Object.entries(CALL_DETAIL_SETTINGS)
        .filter(([, setting]) => !(user.userSettings?.[setting]?.value ?? !OPT_IN_CALL_DETAILS.includes(setting)))
        .map(([label]) => label));

    // A partial update from the shared composer can carry forward sections logged under older settings.
    const headings = new RegExp(`^- (${Object.keys(CALL_DETAIL_SETTINGS).join('|')}):[^\\n]*(?:\\n|$)`, 'gm');
    const fields = Array.from(summary.matchAll(headings));
    let result = '';
    let offset = 0;
    let sectionEnd = 0;
    for (const [index, field] of fields.entries()) {
        if (field.index < sectionEnd) continue;
        const label = field[1];
        sectionEnd = field.index + field[0].length;
        if (MULTILINE_CALL_DETAILS.includes(label)) {
            const endMarker = label === 'Call journey' ? '\n--- JOURNEY END' : '\n--- END';
            const markerIndex = summary.indexOf(endMarker, sectionEnd - 1);
            if (markerIndex !== -1) {
                sectionEnd = markerIndex + endMarker.length;
                if (summary.startsWith('\r\n', sectionEnd)) sectionEnd += 2;
                else if (summary[sectionEnd] === '\n') sectionEnd += 1;
            }
        } else if (label === 'Note' || label === 'Agent notes') {
            sectionEnd = fields[index + 1]?.index ?? summary.length;
        }
        if (disabledLabels.has(label)) {
            result += summary.slice(offset, field.index);
            offset = sectionEnd;
        }
    }
    return offset ? `${result}${summary.slice(offset)}`.trim() : summary;
}

function limitCallNote(description: string): string {
    if (description.length <= NOTE_DESCRIPTION_LIMIT) return description;

    // The generated call note contains only bold tags, breaks, and escaped text.
    let excerpt = '';
    let bold = false;
    for (const [token] of description.matchAll(/<\/?b>|<br\/>|&(?:amp|lt|gt|quot|#039);|./gsu)) {
        const nextBold = token === '<b>' || (bold && token !== '</b>');
        const suffixLength = nextBold ? '</b>…'.length : '…'.length;
        if (excerpt.length + token.length + suffixLength > NOTE_DESCRIPTION_LIMIT) break;
        excerpt += token;
        bold = nextBold;
    }
    return `${excerpt}${bold ? '</b>' : ''}…`;
}

async function pinInboundCall({ user, callId, crmCustomerId, summary }) {
    try {
        const response = await postOnce(user, 'inbound-note', callId, `/customers/${crmCustomerId}/note`, {
            pinned: true, description: limitCallNote(callSummaryHtml(summary))
        }, {
            pendingData: { crmCustomerId, callId },
            readResponse(data) {
                if (typeof data?.noteId !== 'string' || !data.noteId.trim()) throw new Error('DriveCentric did not return a pinned note ID.');
                return { noteId: data.noteId };
            }
        });
        return { noteId: response.data.noteId };
    } catch (error) {
        const status = error.response?.status;
        if ((status === 400 || status === 422) && /\bdescription\b/i.test(error.response?.data?.message ?? '')) {
            return { returnMessage: feedback('DriveCentric rejected the pinned note description. The call was not saved.', 'warning') };
        }
        throw error;
    }
}

function callLegPhone(legs, side: 'from' | 'to', callDirection: string, oppositeNumber: string | undefined) {
    if (!oppositeNumber || !Array.isArray(legs)) return;
    const oppositeSide = side === 'from' ? 'to' : 'from';
    const candidates = new Set<string>();
    for (const leg of legs) {
        if (String(leg?.direction ?? '').toLowerCase() !== callDirection
            || tenDigitPhone(leg[oppositeSide]?.phoneNumber) !== oppositeNumber) continue;
        const number = tenDigitPhone(leg[side]?.phoneNumber);
        if (number) candidates.add(number);
    }
    if (candidates.size === 1) return candidates.values().next().value;
}

function durationSeconds(value) {
    const duration = Number(value);
    if (!Number.isFinite(duration) || duration < 0) throw new Error('Call duration must be a non-negative number of seconds.');
    return duration;
}

function callStatus(value) {
    const status = typeof value === 'string' ? value : value?.code;
    return typeof status === 'string' ? status : undefined;
}

function enabled(user, id) { return user.userSettings?.[id]?.value ?? true; }

function callRecordingUrl(user, link?: string) {
    if (!enabled(user, 'addCallLogRecording') || typeof link !== 'string' || !URL.canParse(link)) return undefined;
    const url = new URL(link);
    return url.protocol === 'https:' && !url.username && !url.password ? link : undefined;
}

function callPhones(callLog, callDirection: string) {
    const from = tenDigitPhone(callLog.from?.phoneNumber);
    const to = tenDigitPhone(callLog.to?.phoneNumber);
    return {
        sourcePhoneNumber: from ?? callLegPhone(callLog.legs, 'from', callDirection, to),
        destinationPhoneNumber: to ?? callLegPhone(callLog.legs, 'to', callDirection, from)
    };
}

function callTranscript({ user, transcript, ringSenseTranscript }, saved?) {
    const includeCall = enabled(user, 'addCallLogTranscript');
    const includeRingSense = enabled(user, 'addCallLogRingSenseRecordingTranscript');
    if (includeCall && transcript) return { text: transcript, source: 'call' };
    if (includeRingSense && ringSenseTranscript) return { text: ringSenseTranscript, source: 'ringSense' };

    const source = saved?.transcriptSource;
    const keepCall = source === 'call' && includeCall && transcript === undefined;
    const keepRingSense = source === 'ringSense' && includeRingSense && ringSenseTranscript === undefined;
    // Older snapshots did not distinguish the two transcript sources.
    const keepLegacy = !source && includeCall && includeRingSense && transcript === undefined && ringSenseTranscript === undefined;
    return { text: keepCall || keepRingSense || keepLegacy ? saved?.body.transcript ?? '' : '', source };
}

async function writeCall(user, data, successMessage: string, writeSummaryNote = true) {
    const { body } = data;
    const response = await request(user, 'POST', '/telephony/save-call-update', body);
    // Download links can contain short-lived credentials and belong only in this submission.
    await saveSnapshot(user, { ...data, body: { ...body, recordingUrl: undefined } });
    let returnMessage = feedback(successMessage);
    if (writeSummaryNote && body.summary.trim()) {
        try {
            await postOnce(user, 'note', [body.callId, hash(body.summary)],
                `/customers/${body.crmCustomerId}/note`, { pinned: false, description: limitCallNote(callSummaryHtml(body.summary)) });
        } catch {
            returnMessage = feedback('Call saved, but its customer timeline note was not confirmed. Check the timeline before retrying.', 'warning');
        }
    }
    return { logId: body.callId, updatedNote: body.summary, returnMessage, extraDataTracking: tracking(response) };
}

async function createCallLog(params) {
    const { user, callLog, contactInfo, additionalSubmission, composedLogDetails, aiNote } = params;
    const callId = callGuid(user, callLog);
    const callDirection = direction(callLog.direction);
    const { sourcePhoneNumber, destinationPhoneNumber } = callPhones(callLog, callDirection);
    if (!sourcePhoneNumber || !destinationPhoneNumber) {
        const missing = !sourcePhoneNumber && !destinationPhoneNumber ? 'source and destination'
            : !sourcePhoneNumber ? 'source' : 'destination';
        return { returnMessage: feedback(`DriveCentric requires 10-digit phone numbers. Check the ${missing} in the RingCentral call record.`, 'warning') };
    }
    const note = enabled(user, 'addCallLogNote') ? params.note ?? '' : '';
    const summary = visibleCallSummary(user, composedLogDetails ?? composeCallLog({ user, callLog: {}, note, aiNote,
        logFormat: getLogFormatType() }));
    const transcript = callTranscript(params);
    const recordingUrl = callRecordingUrl(user, callLog.recording?.link);
    const body = {
        callId, crmUserId: await assignee(params), sourcePhoneNumber, destinationPhoneNumber, direction: callDirection,
        recordingUrl, status: callStatus(callLog.status) ?? (recordingUrl ? 'RecordingAvailable' : undefined),
        startTime: new Date(callLog.startTime).toISOString(),
        duration: callLog.duration === 'pending' ? 0 : durationSeconds(callLog.duration ?? 0),
        callResult: resultType(additionalSubmission?.callResult || callLog.result), summary, transcript: transcript.text
    };
    const details = {
        note, contactName: contactInfo?.name || callLog.from?.name || '',
        subject: enabled(user, 'addCallLogSubject') ? `${callLog.direction} call` : '',
        transcriptSource: transcript.source
    };
    const successMessage = 'Call logged in DriveCentric.';

    if (callDirection === 'outbound') {
        const crmCustomerId = guid(contactInfo?.id, 'CRM customer ID');
        return writeCall(user, { ...details, body: { ...body, crmCustomerId } }, successMessage);
    }

    const { ids, returnMessage } = await resolveInboundDeal({ user, callLog, callId, contactInfo, sourcePhoneNumber });
    if (returnMessage) return { returnMessage };
    await CacheModel.findOrCreate({ where: { id: recordId(user, 'customer-partner-id', ids.crmCustomerId) }, defaults: {
        userId: user.id, cacheKey: 'drivecentric-customer-partner-id', status: 'saved', expiry: null,
        data: { crmCustomerId: ids.crmCustomerId, customerPartnerId: ids.customerPartnerId }
    } });
    const { noteId, returnMessage: noteWarning } = summary.trim()
        ? await pinInboundCall({ user, callId, crmCustomerId: ids.crmCustomerId, summary }) : {};
    if (noteWarning) return { returnMessage: noteWarning };
    const data = { ...details, body: { ...body, crmCustomerId: ids.crmCustomerId }, inbound: { ...ids, noteId } };
    const result = await writeCall(user, data, successMessage, false);
    return { ...result, resolvedContactId: ids.crmCustomerId };
}

async function getCallLog({ user, callLogId }) {
    const data = await snapshot(user, guid(callLogId, 'Call ID'));
    return { callLogInfo: {
        subject: enabled(user, 'addCallLogSubject') ? data.subject : '',
        note: enabled(user, 'addCallLogNote') ? data.note : '',
        fullBody: visibleCallSummary(user, data.body.summary ?? ''),
        fullLogResponse: data, contactName: data.contactName, dispositions: { callResult: data.body.callResult } } };
}

async function updateCallLog(params) {
    const { user, existingCallLog, composedLogDetails, duration, startTime, note, subject, result, status,
        additionalSubmission } = params;
    const callId = guid(existingCallLog.thirdPartyLogId, 'Call ID');
    // Read our own snapshot even if a caller provides existingCallLogDetails.
    const saved = await snapshot(user, callId);
    const sourcePhoneNumber = tenDigitPhone(saved.body.sourcePhoneNumber);
    const destinationPhoneNumber = tenDigitPhone(saved.body.destinationPhoneNumber);
    if (!sourcePhoneNumber || !destinationPhoneNumber) {
        throw new Error('DriveCentric requires valid 10-digit phone numbers for both parties on the saved call.');
    }
    const transcript = callTranscript(params, saved);
    const recordingUrl = callRecordingUrl(user, params.recordingUrl || params.recordingDownloadLink);
    const data = { ...saved, transcriptSource: transcript.source,
        body: { ...saved.body, sourcePhoneNumber, destinationPhoneNumber, transcript: transcript.text,
            recordingUrl, status: callStatus(status) ?? (recordingUrl ? 'RecordingAvailable' : undefined) } };
    data.note = enabled(user, 'addCallLogNote') ? note ?? saved.note : '';
    const summary = composedLogDetails ?? (note !== undefined && enabled(user, 'addCallLogNote')
        ? composeCallLog({ user, callLog: {}, note, logFormat: getLogFormatType() }) : saved.body.summary);
    data.body.summary = visibleCallSummary(user, summary ?? '');
    data.subject = enabled(user, 'addCallLogSubject') ? subject ?? saved.subject : '';
    if (duration !== undefined && duration !== 'pending') data.body.duration = durationSeconds(duration);
    if (startTime !== undefined) data.body.startTime = new Date(startTime).toISOString();
    if (result !== undefined || additionalSubmission?.callResult) data.body.callResult = resultType(additionalSubmission?.callResult || result);
    if (additionalSubmission?.isAssignedToUser) data.body.crmUserId = await assignee(params);
    return writeCall(user, data, 'Call updated in DriveCentric.', !saved.inbound || data.body.summary !== saved.body.summary);
}

async function upsertCallDisposition({ user, existingCallLog, dispositions }) {
    const callResult = dispositions?.callResult;
    // The call log endpoint saves notes. The disposition request can arrive without a result selection.
    if (callResult == null || callResult === '') return { logId: existingCallLog.thirdPartyLogId };
    if (!CALL_RESULTS.includes(callResult)) throw new Error('Select a supported DriveCentric call result.');
    return updateCallLog({ user, existingCallLog, additionalSubmission: { callResult } });
}

async function createSelectedMessageLog({ user, contactInfo, messages, sharedSMSLogContent }) {
    if (messages.some(message => !['SMS', 'MMS'].includes(message.type || 'SMS') || message.to?.length > 1)) {
        throw new Error('DriveCentric selected message logging requires one-to-one SMS/MMS messages.');
    }
    if (messages.some(message => message.attachments?.some(attachment => attachment.type === 'MmsAttachment'))) {
        throw new Error('DriveCentric selected message notes do not include MMS attachments. Log those messages individually.');
    }
    if (messages.some(message => !message.id)) throw new Error('A stable RingCentral message ID is required for deduplication.');

    const crmCustomerId = guid(contactInfo.id, 'CRM customer ID');
    const messageIds = messages.map(message => String(message.id)).sort();
    const title = noteHtml(sharedSMSLogContent.subject || 'Selected messages');
    const body = noteHtml(sharedSMSLogContent.body, /^(?:Conversation summary|Participants|Conversation \([^)]+\))$/gm);
    const description = `<b>${title}</b><br/><br/>${body}`;
    const response = await postOnce(user, 'selected-message-note', [crmCustomerId, messageIds],
        `/customers/${crmCustomerId}/note`, { pinned: false, description }, {
            pendingData: { crmCustomerId, messageIds },
            readResponse(data) {
                if (typeof data?.noteId !== 'string' || !data.noteId.trim()) throw new Error('DriveCentric did not return a selected message note ID.');
                return { noteId: data.noteId };
            }
        });
    return { logId: response.data.noteId, returnMessage: feedback('Selected messages saved as a DriveCentric customer note.'), extraDataTracking: tracking(response) };
}

async function createMessageLog(params) {
    const { user, message, messages, contactInfo, sharedSMSLogContent, recordingLink, faxDocLink, imageDownloadLink } = params;
    if (sharedSMSLogContent?.body && Array.isArray(messages) && messages.length > 0) {
        return createSelectedMessageLog({ user, contactInfo, messages, sharedSMSLogContent });
    }
    if (sharedSMSLogContent || !message || recordingLink || faxDocLink || !['SMS', 'MMS'].includes(message.type || 'SMS')) {
        throw new Error('DriveCentric supports individual SMS/MMS records and selected message notes. Shared conversation summaries, voicemail and fax message logging are not supported.');
    }
    if (!message.id) throw new Error('A stable RingCentral message ID is required for deduplication.');
    if (message.to?.length !== 1) throw new Error('DriveCentric message logging requires exactly one recipient.');
    const media = (message.attachments || []).filter(attachment => attachment.type === 'MmsAttachment');
    if (media.length > 1 || media.some(attachment => !attachment.contentType?.startsWith('image/')) || (media.length && !imageDownloadLink)) {
        throw new Error('DriveCentric MMS logging currently requires one image with a raw download URL.');
    }
    if (imageDownloadLink && new URL(imageDownloadLink).protocol !== 'https:') throw new Error('MMS download URL must use HTTPS.');
    const body = {
        messageId: String(message.id), crmCustomerId: guid(contactInfo.id, 'CRM customer ID'),
        crmUserId: await assignee(params), sourcePhoneNumber: phone(message.from?.phoneNumber),
        destinationPhoneNumber: phone(message.to[0]?.phoneNumber), direction: direction(message.direction),
        body: message.subject || '', mediaUrls: imageDownloadLink ? [imageDownloadLink] : []
    };
    const response = await postOnce(user, 'message', [body.messageId, body.crmCustomerId], '/telephony/save-text-message', body);
    return { logId: body.messageId, returnMessage: feedback('Message logged in DriveCentric.'), extraDataTracking: tracking(response) };
}

async function updateMessageLog(params) {
    // DriveCentric stores individual messages; a new message in a conversation is another POST.
    return createMessageLog(params);
}

async function setAgentLines({ user, entries }) {
    if (!Array.isArray(entries) || !entries.length) throw new Error('At least one agent-line entry is required.');
    const normalized = entries.map(entry => {
        const agentLine = entry.agentLine == null ? '' : String(entry.agentLine).trim();
        if (agentLine && !/^(?:1)?[2-9]\d{9}$/.test(agentLine)) throw new Error('Agent lines must contain 10 digits, or 11 digits beginning with 1.');
        return { userId: guid(entry.userId, 'CRM user ID'), agentLine };
    });
    let successCount = 0;
    const failures: any[] = [];
    for (let offset = 0; offset < normalized.length; offset += 25) {
        const response = await request(user, 'POST', '/telephony/agent-lines', { entries: normalized.slice(offset, offset + 25) });
        successCount += response.data.successCount || 0;
        failures.push(...(response.data.failures || []));
    }
    return { successful: failures.length === 0, successCount, failures };
}

module.exports = { getAuthType, getBasicAuth, getOauthInfo, getLogFormatType, getUserInfo, getUserList,
    getManagedAuthOptions, unAuthorize, findContact, findContactWithName, createContact, canResolveCallLogContact, createCallLog,
    updateCallLog, getCallLog, upsertCallDisposition, createMessageLog, updateMessageLog, setAgentLines };

export {};
