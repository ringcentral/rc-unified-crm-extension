/* eslint-disable no-control-regex */
/* eslint-disable no-param-reassign */
// @ts-check

const axios = /** @type {any} */ (require('axios'));
const moment = /** @type {any} */ (require('moment'));
const url = /** @type {any} */ (require('url'));
const { parsePhoneNumber } = /** @type {any} */ (require('awesome-phonenumber'));
const { LOG_DETAILS_FORMAT_TYPE } = /** @type {any} */ (require('@app-connect/core/lib/constants'));
const { resolveMessageLogDateFormat } = /** @type {any} */ (require('@app-connect/core/lib/messageLogDateFormat'));
const logger = /** @type {any} */ (require('@app-connect/core/lib/logger'));
const { handleDatabaseError } = /** @type {any} */ (require('@app-connect/core/lib/errorHandler'));
function getAuthType() {
    return 'oauth';
}

function getLogFormatType() {
    return LOG_DETAILS_FORMAT_TYPE.PLAIN_TEXT;
}

async function getOauthInfo({ hostname }) {
    const tokenUrl = `https://${hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token`;
    return {
        clientId: process.env.NETSUITE_CRM_CLIENT_ID,
        clientSecret: process.env.NETSUITE_CRM_CLIENT_SECRET,
        accessTokenUri: tokenUrl,
        redirectUri: 'https://ringcentral.github.io/ringcentral-embeddable/redirect.html'
    }
}

function accountIdFromHostname(hostname) {
    if (typeof hostname !== 'string' || !hostname.includes('.')) return null;
    const accountId = hostname.split('.')[0];
    if (!accountId || !/^[A-Za-z0-9_-]+$/.test(accountId)) return null;
    return accountId;
}

async function getUserInfo({ authHeader, query }) {
    try {
        let getCurrentLoggedInUserResponse;

        const getCurrentLoggedInUserUrl = `https://${query.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_getcurrentuser&deploy=customdeploy_getcurrentuser`;
        getCurrentLoggedInUserResponse = await axios.get(getCurrentLoggedInUserUrl, {
            headers: { 'Authorization': authHeader }
        });
        let oneWorldEnabled;
        try {
            const checkOneWorldLicenseUrl = `https://${query.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_getoneworldlicense_scriptid&deploy=customdeploy_getoneworldlicense_deployid`;
            const oneWorldLicenseResponse = await axios.get(checkOneWorldLicenseUrl, {
                headers: { 'Authorization': authHeader }
            });
            oneWorldEnabled = oneWorldLicenseResponse?.data?.oneWorldEnabled;
        } catch (error) {
            logger.error("Error in getting OneWorldLicense", { stack: error.stack });
            const subsidiaryId = getCurrentLoggedInUserResponse?.data?.subsidiary;
            if (subsidiaryId !== undefined && subsidiaryId !== '') {
                oneWorldEnabled = true;
            }
        }
        try {
            const checkPermissionSetUrl = `https://${query.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_checkrolepermissionscriptid&deploy=customdeploy_checkrolepermissiondeployid`;
            const requestData = {
                requiredPermissions: [
                    "LIST_CONTACT",
                    "REPO_ANALYTICS",
                    "TRAN_SALESORD",
                    "LIST_CUSTJOB",
                    "ADMI_LOGIN_OAUTH2",
                    "ADMI_RESTWEBSERVICES",
                    "LIST_CALL",
                    "LIST_SUBSIDIARY"
                ]
            };
            const permissionMessages = {
                "LIST_CONTACT": "List -> Contact -> Full",
                "LIST_CUSTJOB": "List -> Customer -> Full",
                "LIST_CALL": "List -> Phone Calls -> Full",
                "LIST_SUBSIDIARY": "List -> Subsidiaries -> View",
                "REPO_ANALYTICS": "Report -> SuiteAnalytics Workbook -> Edit",
                "TRAN_SALESORD": "Transactions -> Sales Orders -> Full",
                "ADMI_LOGIN_OAUTH2": "Setup -> Log in using OAuth 2.0 Access Tokens -> Full",
                "ADMI_RESTWEBSERVICES": "Setup -> REST Web Services -> Full"
            };

            const permissionsResponse = await axios.post(checkPermissionSetUrl, requestData, {
                headers: { 'Authorization': authHeader }
            });
            const missingPermissions = Object.keys(permissionsResponse?.data?.permissionResults).filter(permission => {
                if (permission === "LIST_SUBSIDIARY" && !oneWorldEnabled) {
                    return false; // Skip this permission if oneWorldEnabled is false
                }
                return !permissionsResponse?.data?.permissionResults[permission]; // Include other permissions that are not granted
            });
            if (missingPermissions.length > 0) {
                const missingSpecificPermissions = missingPermissions.filter(permission => permissionMessages[permission]);
                let requiredPermissions = `To connect, you need the following specific permissions: ${missingSpecificPermissions.map(permission => permissionMessages[permission]).join(", ")}.`;
                // let requiredPermissions = `Following permissions are missing in your role: ${missingPermissions.join(", ")}.`;
                return {
                    successful: false,
                    returnMessage: {
                        messageType: 'warning',
                        message: requiredPermissions,
                        ttl: 60000
                    }
                }
            }

        } catch (error) {
            logger.error("Error in getting permission set", { stack: error.stack });
        }
        // Identity comes only from the authenticated restlet and the account the token was issued for.
        // entity and company on the OAuth callback are caller-controlled and are not read.
        const trustedEntity = getCurrentLoggedInUserResponse?.data?.id;
        const accountId = accountIdFromHostname(query.hostname);
        if (trustedEntity === undefined || trustedEntity === null || trustedEntity === '' || !accountId) {
            logger.warn('NetSuite identity could not be derived from the authenticated user');
            return {
                successful: false,
                returnMessage: {
                    messageType: 'warning',
                    message: 'Could not verify your NetSuite identity. Please try reconnecting to NetSuite.',
                    ttl: 10000
                }
            };
        }

        return {
            successful: true,
            platformUserInfo: {
                id: `${String(trustedEntity)}-${accountId}-netsuite`,
                name: getCurrentLoggedInUserResponse?.data?.name,
                platformAdditionalInfo: {
                    email: getCurrentLoggedInUserResponse?.data?.email,
                    name: getCurrentLoggedInUserResponse?.data?.name,
                    subsidiaryId: getCurrentLoggedInUserResponse?.data?.subsidiary,
                    oneWorldEnabled: oneWorldEnabled,
                },

            },
            returnMessage: {
                messageType: 'success',
                message: 'Connected to NetSuite.',
                ttl: 1000
            }
        };
    } catch (error) {
        const errorDetails = netSuiteErrorDetails(error, "Could not load user information");
        logger.error("Error in getting employee information", { status: error?.response?.status, errorDetails });
        return {
            successful: false,
            returnMessage: {
                messageType: 'warning',
                message: errorDetails,
                details: [
                    {
                        title: 'Details',
                        items: [
                            {
                                id: '1',
                                type: 'text',
                                text: `NetSuite was unable to fetch information for the currently logged in user. Please check your permissions in NetSuite and make sure you have permission to access and read user information.`
                            }
                        ]
                    }
                ],
                ttl: 60000
            }
        }
    }
}

async function getUserList({ user, authHeader }) {
    try {
        const query = {
            q: "SELECT id, firstname,middlename, lastname, email, giveaccess, isinactive FROM employee"
        };

        const userListResponse = await axios.post(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`, query, {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
        });

        const userList = [];
        if (userListResponse?.data?.items?.length > 0) {
            for (const user of userListResponse?.data?.items) {
                if (user.email === undefined || user.email === null || user.email === '') continue;
                userList.push({
                    id: user.id,
                    name: [user.firstname, user.middlename, user.lastname].filter(Boolean).join(' '),
                    email: user.email
                });
            }
        }
        return userList;
    } catch (error) {
        logger.error("Error in getting user list", { errorDetails: netSuiteErrorDetails(error, "Error in getting user list") });
        return [];
    }
}

async function unAuthorize({ user }) {
    const revokeUrl = `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/revoke`;
    const basicAuthHeader = Buffer.from(`${process.env.NETSUITE_CRM_CLIENT_ID}:${process.env.NETSUITE_CRM_CLIENT_SECRET}`).toString('base64');
    const refreshTokenParams = new url.URLSearchParams({
        token: user.refreshToken
    });
    await axios.post(
        revokeUrl,
        refreshTokenParams,
        {
            headers: { 'Authorization': `Basic ${basicAuthHeader}` }
        });
    // remove user credentials
    user.accessToken = '';
    user.refreshToken = '';
    try {
        await user.save();
    }
    catch (error) {
        return handleDatabaseError(error, 'Error saving user');
    }
    return {
        returnMessage: {
            messageType: 'success',
            message: 'Logged out of NetSuite',
            ttl: 3000
        }
    }
}
async function upsertCallDisposition({ user, existingCallLog, authHeader, dispositions }) {
    const existingCallLogId = existingCallLog.thirdPartyLogId.split('.')[0];
    const baseUrl = `https://${user.hostname.split(".")[0]}`;

    try {
        const getLogRes = await axios.get(
            `${baseUrl}.suitetalk.api.netsuite.com/services/rest/record/v1/phonecall/${existingCallLogId}`,
            { headers: { 'Authorization': authHeader } }
        );

        const note = getLogRes.data.message;
        const title = getLogRes.data.title;
        let sanitizedNote = sanitizeNote({ note });
        const isSalesOrderCallLogEnable = user.userSettings?.enableSalesOrderLogging?.value ?? false;
        const isOpportunityCallLogEnable = user.userSettings?.enableOpportunityLogging?.value ?? false;

        // Handle Sales Order logging
        if (dispositions?.salesorder && isSalesOrderCallLogEnable) {
            sanitizedNote = await handleDispositionNote({
                baseUrl,
                authHeader,
                note,
                title,
                sanitizedNote,
                dispositionId: dispositions.salesorder,
                dispositionType: 'salesorder',
                existingCallLogId
            });
        }

        // Handle Opportunity logging
        if (dispositions?.opportunity && isOpportunityCallLogEnable) {
            sanitizedNote = await handleDispositionNote({
                baseUrl,
                authHeader,
                note,
                title,
                sanitizedNote,
                dispositionId: dispositions.opportunity,
                dispositionType: 'opportunity',
                existingCallLogId
            });
        }

        return { logId: existingCallLogId };
    } catch (error) {
        logger.error("Error in upsertCallDisposition", { stack: error.stack });
    }
}

async function handleDispositionNote({
    baseUrl,
    authHeader,
    note,
    title,
    sanitizedNote,
    dispositionId,
    dispositionType,
    existingCallLogId
}) {
    const createUserNotesUrl = `${baseUrl}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_createusernotes&deploy=customdeploy_createusernotes`;

    try {
        let noteId = undefined;
        switch (dispositionType) {
            case 'salesorder':
                noteId = extractNoteIdFromNote({ note, targetSalesOrderId: dispositionId });
                break;
            case 'opportunity':
                noteId = extractNoteIdFromOpportunityNote({ note, targetOpportunityId: dispositionId });
                break;
        }

        if (!noteId) {
            // Create new note
            const postBody = {
                salesOrderId: dispositionId,
                noteTitle: title,
                noteText: sanitizedNote ?? 'empty'
            };

            const createNoteResponse = await axios.post(createUserNotesUrl, postBody, {
                headers: { 'Authorization': authHeader }
            });

            if (createNoteResponse?.data?.success) {
                const noteUrl = `${baseUrl}.app.netsuite.com/app/crm/common/note.nl?id=${createNoteResponse.data.noteId}`;
                let updatedNote = sanitizedNote;
                switch (dispositionType) {
                    case 'salesorder':
                        updatedNote = upsertNetSuiteUserNoteUrl({ body: sanitizedNote, userNoteUrl: noteUrl, salesOrderId: dispositionId });
                        break;
                    case 'opportunity':
                        updatedNote = upsertNetSuiteOpportunityNoteUrl({ body: sanitizedNote, opportunityNoteUrl: noteUrl, opportunityId: dispositionId });
                        break;
                }
                await axios.patch(
                    `${baseUrl}.suitetalk.api.netsuite.com/services/rest/record/v1/phoneCall/${existingCallLogId}`,
                    { message: updatedNote },
                    { headers: { 'Authorization': authHeader } }
                );
                return updatedNote;
            }
        } else {
            // Update existing note
            const updateBody = {
                noteTitle: title,
                noteText: sanitizedNote ?? 'empty',
                noteId
            };
            await axios.put(createUserNotesUrl, updateBody, {
                headers: { 'Authorization': authHeader }
            });
            return sanitizedNote;
        }
    } catch (error) {
        logger.error(`Error in logging calls against ${dispositionType}`, { stack: error.stack });
        throw error;
    }
}

// NetSuite requires seven digits. Formatting can make an extension look longer.
function hasMinimumPhoneDigits(phoneNumber: string) {
    return String(phoneNumber ?? '').replace(/\D/g, '').length >= 7;
}

async function findContact({ user, authHeader, phoneNumber, overridingFormat, isExtension }) {
    if (isExtension === 'true' || isExtension === true || !hasMinimumPhoneDigits(phoneNumber)) {
        return {
            successful: false,
            matchedContactInfo: []
        }
    }
    // const requestStartTime = new Date().getTime();
    try {
        const phoneNumberObj = parsePhoneNumber(phoneNumber.replace(' ', '+'));
        const phoneNumberWithoutCountryCode = phoneNumberObj.number.significant;
        const matchedContactInfo = [];
        const phoneFields = user.userSettings?.phoneFieldsId?.value ?? [];
        const contactSearch = user.userSettings?.contactsSearchId?.value ?? [];
        if (phoneFields.length === 0) {
            phoneFields.push('phone', 'homePhone', 'mobilePhone', 'officePhone', 'altPhone');
        }
        if (contactSearch.length === 0) {
            contactSearch.push('contact', 'customer', 'vendor');
        }
        const commonFields = phoneFields.filter(f => f !== 'altPhone' && f !== 'officePhone');
        const contactFields = [...commonFields];
        const customerFields = [...commonFields];
        const vendorFields = [...commonFields];
        if (phoneFields.includes('altPhone')) {
            customerFields.push('altPhone');
            vendorFields.push('altPhone');
        }
        if (phoneFields.includes('officePhone')) {
            contactFields.push('officePhone');
        }
        const { enableSalesOrderLogging = false } = user.userSettings;
        const { enableOpportunityLogging = { value: false } } = user.userSettings;
        const dateBeforeThreeYear = getThreeYearsBeforeDate();
        const numberToQueryArray = [];
        if (overridingFormat !== '') {
            const formats = overridingFormat.split(',');
            numberToQueryArray.push(phoneNumber.replace(' ', '+')); //This is an E.164 format search, as the new contact was created by App Connect using the E.164 format.
            for (var format of formats) {
                const phoneNumberObj = parsePhoneNumber(phoneNumber.replace(' ', '+'));
                if (phoneNumberObj.valid) {
                    const phoneNumberWithoutCountryCode = phoneNumberObj.number.significant;
                    let formattedNumber = format;
                    for (const numberBit of phoneNumberWithoutCountryCode) {
                        formattedNumber = formattedNumber.replace(/[*#]/, numberBit);
                    }
                    numberToQueryArray.push(formattedNumber);
                }
            }
        } else {
            numberToQueryArray.push(phoneNumberWithoutCountryCode);
        }
        for (var numberToQuery of numberToQueryArray) {
            const contactQuery = `SELECT id,firstName,middleName,lastName,entitytitle,phone,company,datecreated,lastmodifieddate FROM contact WHERE lastmodifieddate >= to_date('${dateBeforeThreeYear}', 'yyyy-mm-dd hh24:mi:ss') AND (${buildContactSearchCondition(contactFields, numberToQuery, overridingFormat)})`;
            const customerQuery = `SELECT id,firstName,middleName,lastName,entitytitle,phone,datecreated,lastmodifieddate FROM customer WHERE lastmodifieddate >= to_date('${dateBeforeThreeYear}', 'yyyy-mm-dd hh24:mi:ss') AND (${buildContactSearchCondition(customerFields, numberToQuery, overridingFormat)})`;
            const vendorQuery = `SELECT id,firstName,middleName,lastName,entitytitle,phone,datecreated,lastmodifieddate FROM vendor WHERE lastmodifieddate >= to_date('${dateBeforeThreeYear}', 'yyyy-mm-dd hh24:mi:ss') AND (${buildContactSearchCondition(vendorFields, numberToQuery, overridingFormat)})`;

            const parallelTasks = [];

            if (contactSearch.includes('contact')) {
                parallelTasks.push((async () => {
                    const personInfo = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
                        {
                            q: contactQuery
                        },
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
                        });
                    if (personInfo.data.items.length > 0) {
                        for (var result of personInfo.data.items) {
                            let firstName = result.firstname ?? '';
                            let middleName = result.middlename ?? '';
                            let lastName = result.lastname ?? '';
                            let salesOrders = [];
                            let opportunities = [];
                            const contactName = (firstName + middleName + lastName).length > 0 ? `${firstName} ${middleName} ${lastName}` : result.entitytitle;
                            if (result?.company) {
                                try {
                                    if (enableSalesOrderLogging.value) {

                                        const salesOrderResponse = await findSalesOrdersAgainstContact({ user, authHeader, contactId: result.company });
                                        for (const salesOrder of salesOrderResponse?.data?.items ?? []) {
                                            salesOrders.push({
                                                const: salesOrder?.id,
                                                title: salesOrder?.trandisplayname
                                            });
                                        }
                                    }
                                    if (enableOpportunityLogging.value) {
                                        const opportunityResponse = await findOpportunitiesAgainstContact({ user, authHeader, contactId: result.company });
                                        for (const opportunity of opportunityResponse?.data?.items ?? []) {
                                            opportunities.push({
                                                const: opportunity?.id,
                                                title: opportunity?.trandisplayname
                                            });
                                        }
                                    }
                                } catch (error) {
                                    logger.error("Error in SalesOrder/Opportunity in contact", { stack: error.stack });
                                }
                            }
                            matchedContactInfo.push({
                                id: result.id,
                                name: contactName,
                                phone: result.phone ?? '',
                                homephone: result.homephone ?? '',
                                mobilephone: result.mobilephone ?? '',
                                officephone: result.officephone ?? '',
                                createdDate: result.datecreated ?? '',
                                mostRecentActivityDate: result.lastmodifieddate ?? '',
                                additionalInfo: {
                                    ...(salesOrders.length > 0 ? { salesorder: salesOrders } : {}),
                                    ...(opportunities.length > 0 ? { opportunity: opportunities } : {})
                                },
                                type: 'contact'
                            })
                        }
                    }
                })().catch(error => {
                    logger.error('Error in contact search', { stack: error.stack });
                }));
            }

            if (contactSearch.includes('customer')) {
                parallelTasks.push((async () => {
                    const customerInfo = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
                        {
                            q: customerQuery
                        },
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
                        });
                    if (customerInfo.data.items.length > 0) {
                        for (const result of customerInfo.data.items) {
                            let salesOrders = [];
                            let opportunities = [];
                            try {
                                if (enableSalesOrderLogging.value) {

                                    const salesOrderResponse = await findSalesOrdersAgainstContact({ user, authHeader, contactId: result.id });
                                    for (const salesOrder of salesOrderResponse?.data?.items ?? []) {
                                        salesOrders.push({
                                            const: salesOrder?.id,
                                            title: salesOrder?.trandisplayname
                                        });
                                    }
                                }
                                if (enableOpportunityLogging.value) {
                                    const opportunityResponse = await findOpportunitiesAgainstContact({ user, authHeader, contactId: result.id });
                                    for (const opportunity of opportunityResponse?.data?.items ?? []) {
                                        opportunities.push({
                                            const: opportunity?.id,
                                            title: opportunity?.trandisplayname
                                        });
                                    }
                                }
                            } catch (error) {
                                logger.error("Error in SalesOrder/Opportunity search", { stack: error.stack });
                            }
                            let firstName = result.firstname ?? '';
                            let middleName = result.middlename ?? '';
                            let lastName = result.lastname ?? '';
                            const customerName = (firstName + middleName + lastName).length > 0 ? `${firstName} ${middleName} ${lastName}` : result.entitytitle;
                            matchedContactInfo.push({
                                id: result.id,
                                name: customerName,
                                phone: result.phone ?? '',
                                homephone: result.homephone ?? '',
                                mobilephone: result.mobilephone ?? '',
                                altphone: result.altphone ?? '',
                                createdDate: result.datecreated ?? '',
                                mostRecentActivityDate: result.lastmodifieddate ?? '',
                                additionalInfo: {
                                    ...(salesOrders.length > 0 ? { salesorder: salesOrders } : {}),
                                    ...(opportunities.length > 0 ? { opportunity: opportunities } : {})
                                },
                                type: 'custjob'
                            })
                        }
                    }
                })().catch(error => {
                    logger.error('Error in customer search', { stack: error.stack });
                }));
            }

            if (contactSearch.includes('vendor')) {
                parallelTasks.push((async () => {
                    const vendorInfo = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
                        {
                            q: vendorQuery
                        },
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
                        });
                    if (vendorInfo.data.items.length > 0) {
                        for (const result of vendorInfo.data.items) {
                            const first = (result.firstname || '').trim();
                            const middle = (result.middlename || '').trim();
                            const last = (result.lastname || '').trim();
                            const nameFromParts = [first, middle, last].filter(Boolean).join(' ');
                            const vendorName = nameFromParts || result.companyname || result.companyName || result.entitytitle || '';
                            matchedContactInfo.push({
                                id: result.id,
                                name: vendorName,
                                phone: result.phone ?? '',
                                altphone: result.altphone ?? '',
                                createdDate: result.datecreated ?? '',
                                mostRecentActivityDate: result.lastmodifieddate ?? '',
                                additionalInfo: {},
                                type: 'vendor'
                            })
                        }
                    }
                })().catch(error => {
                    logger.error('Error in vendor search', { stack: error.stack });
                }));
            }

            if (parallelTasks.length > 0) {
                await Promise.all(parallelTasks);
            }
        }
        matchedContactInfo.push({
            id: 'createNewContact',
            name: 'Create new contact...',
            additionalInfo: null,
            isNewContact: true
        });
        //Enable this after testing
        // matchedContactInfo.push({
        //     id: 'searchContact',
        //     name: 'Search NetSuite',
        //     additionalInfo: null,
        //     isFindContact: true
        // });
        // const requestEndTime = new Date().getTime();
        // console.log({ message: "Time taken to find contact", time: (requestEndTime - requestStartTime) / 1000 });
        return {
            successful: true,
            matchedContactInfo,
        };
    } catch (error) {
        logger.error("Error in finding contact", { stack: error.stack });
        let errorMessage = netSuiteErrorDetails(error, "Contact not found");
        errorMessage += ' OR Permission violation: You need the "Lists -> Contact -> FULL, Lists -> Customers -> FULL" permission to access this page.';
        return {
            successful: false,
            returnMessage: {
                messageType: 'warning',
                message: errorMessage,
                details: [
                    {
                        title: 'Details',
                        items: [
                            {
                                id: '1',
                                type: 'text',
                                text: `A contact with the phone number ${phoneNumber} could not be found in your NetSuite account.`
                            }
                        ]
                    }
                ],
                ttl: 60000
            }
        }
    }
}
async function findContactWithName({ user, authHeader, name }) {
    const matchedContactInfo = [];
    const seenResults = new Set();
    const searchName = String(name ?? '').trim().replace(/'/g, "''");
    const contactSearch = user.userSettings?.contactsSearchId?.value ?? [];
    if (contactSearch.length === 0) {
        contactSearch.push('contact', 'customer', 'vendor');
    }
    const isContactOnlySearch = contactSearch.length === 1 && contactSearch.includes('contact');
    const { enableSalesOrderLogging = false } = user.userSettings;
    const { enableOpportunityLogging = { value: false } } = user.userSettings;
    const suiteQlUrl = `https://${user.hostname.split('.')[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`;
    const suiteQlHeaders = { Authorization: authHeader, 'Content-Type': 'application/json', Prefer: 'transient' };

    const pushUniqueResult = (entry) => {
        const key = `${entry.type}-${entry.id}`;
        if (seenResults.has(key)) {
            return;
        }
        seenResults.add(key);
        matchedContactInfo.push(entry);
    };

    const formatPersonName = (result) => {
        const firstName = (result.firstname ?? '').trim();
        const middleName = (result.middlename ?? '').trim();
        const lastName = (result.lastname ?? '').trim();
        const nameFromParts = [firstName, middleName, lastName].filter(Boolean).join(' ');
        return nameFromParts || result.entitytitle || '';
    };

    const formatContactDisplayName = (result) => {
        return formatPersonName(result) || result.entitytitle || '';
    };

    const formatCustomerDisplayName = (result) => {
        const companyName = (result.companyname ?? result.companyName ?? '').trim();
        return companyName || formatPersonName(result) || result.entitytitle || result.entityid || '';
    };

    const formatVendorDisplayName = (result) => {
        const personName = formatPersonName(result);
        const companyName = (result.companyname ?? result.companyName ?? '').trim();
        return personName || companyName || result.entitytitle || result.entityid || '';
    };

    const nameMatchClause = (fieldPrefix = '') => {
        const prefix = fieldPrefix ? `${fieldPrefix}.` : '';
        return [
            `LOWER(${prefix}firstname) = LOWER('${searchName}')`,
            `LOWER(${prefix}lastname) = LOWER('${searchName}')`,
            `LOWER(${prefix}entitytitle) = LOWER('${searchName}')`,
            `LOWER(${prefix}firstname) LIKE LOWER('%${searchName}%')`,
            `LOWER(${prefix}lastname) LIKE LOWER('%${searchName}%')`,
            `LOWER(${prefix}entitytitle) LIKE LOWER('%${searchName}%')`
        ].join(' OR ');
    };

    const contactSelectColumns = `contact.id, contact.firstname, contact.middlename, contact.lastname, contact.entitytitle, contact.phone, contact.homephone, contact.mobilephone, contact.officephone, contact.company, customer.companyname AS companyname`;
    const contactNameQuery = `SELECT ${contactSelectColumns} FROM contact LEFT JOIN customer ON contact.company = customer.id WHERE ${nameMatchClause('contact')}`;
    const contactByCompanyQuery = `SELECT ${contactSelectColumns} FROM contact LEFT JOIN customer ON contact.company = customer.id WHERE LOWER(customer.companyname) LIKE LOWER('%${searchName}%') OR LOWER(customer.entityid) LIKE LOWER('%${searchName}%')`;
    const customerQuery = `SELECT * FROM customer WHERE ${nameMatchClause()} OR LOWER(companyname) LIKE LOWER('%${searchName}%') OR LOWER(entityid) LIKE LOWER('%${searchName}%')`;
    const vendorQuery = `SELECT * FROM vendor WHERE ${nameMatchClause()} OR LOWER(companyname) LIKE LOWER('%${searchName}%') OR LOWER(entityid) LIKE LOWER('%${searchName}%')`;

    const runSuiteQlQuery = async (query) => {
        try {
            const response = await axios.post(suiteQlUrl, { q: query }, { headers: suiteQlHeaders });
            return response.data?.items ?? [];
        }
        catch (error) {
            logger.error('NetSuite findContactWithName SuiteQL query failed', { status: error.response?.status, errorDetails: netSuiteErrorDetails(error, 'SuiteQL query failed'), stack: error.stack });
            return [];
        }
    };

    const addContactResults = async (items) => {
        for (const result of items) {
            let salesOrders = [];
            let opportunities = [];
            const personName = formatContactDisplayName(result);
            const associatedCompanyName = (result.companyname ?? result.companyName ?? '').trim();
            const contactName = (associatedCompanyName && !isContactOnlySearch)
                ? `${personName} - (${associatedCompanyName})`
                : personName;
            if (result?.company) {
                try {
                    if (enableSalesOrderLogging?.value) {
                        const salesOrderResponse = await findSalesOrdersAgainstContact({ user, authHeader, contactId: result.company });
                        for (const salesOrder of salesOrderResponse?.data?.items ?? []) {
                            salesOrders.push({
                                const: salesOrder?.id,
                                title: salesOrder?.trandisplayname
                            });
                        }
                    }
                    if (enableOpportunityLogging?.value) {
                        const opportunityResponse = await findOpportunitiesAgainstContact({ user, authHeader, contactId: result.company });
                        for (const opportunity of opportunityResponse?.data?.items ?? []) {
                            opportunities.push({
                                const: opportunity?.id,
                                title: opportunity?.trandisplayname
                            });
                        }
                    }
                }
                catch (error) {
                    logger.error('Error in SalesOrder/Opportunity in contact', { stack: error.stack });
                }
            }
            pushUniqueResult({
                id: result.id,
                name: contactName,
                phone: result.phone ?? '',
                homephone: result.homephone ?? '',
                mobilephone: result.mobilephone ?? '',
                officephone: result.officephone ?? '',
                additionalInfo: {
                    ...(salesOrders.length > 0 ? { salesorder: salesOrders } : {}),
                    ...(opportunities.length > 0 ? { opportunity: opportunities } : {})
                },
                type: 'contact'
            });
        }
    };

    if (contactSearch.includes('contact')) {
        const contactNameResults = await runSuiteQlQuery(contactNameQuery);
        await addContactResults(contactNameResults);

        const contactCompanyResults = await runSuiteQlQuery(contactByCompanyQuery);
        await addContactResults(contactCompanyResults);
    }
    if (contactSearch.includes('vendor')) {
        const vendorResults = await runSuiteQlQuery(vendorQuery);
        if (vendorResults.length > 0) {
            for (const result of vendorResults) {
                pushUniqueResult({
                    id: result.id,
                    name: formatVendorDisplayName(result),
                    phone: result.phone ?? '',
                    altphone: result.altphone ?? '',
                    additionalInfo: {},
                    type: 'vendor'
                });
            }
        }
    }
    if (contactSearch.includes('customer')) {
        const customerResults = await runSuiteQlQuery(customerQuery);
        if (customerResults.length > 0) {
            for (const result of customerResults) {
                let salesOrders = [];
                let opportunities = [];
                try {
                    if (enableSalesOrderLogging?.value) {
                        const salesOrderResponse = await findSalesOrdersAgainstContact({ user, authHeader, contactId: result.id });
                        for (const salesOrder of salesOrderResponse?.data?.items ?? []) {
                            salesOrders.push({
                                const: salesOrder?.id,
                                title: salesOrder?.trandisplayname
                            });
                        }
                    }
                    if (enableOpportunityLogging?.value) {
                        const opportunityResponse = await findOpportunitiesAgainstContact({ user, authHeader, contactId: result.id });
                        for (const opportunity of opportunityResponse?.data?.items ?? []) {
                            opportunities.push({
                                const: opportunity?.id,
                                title: opportunity?.title
                            });
                        }
                    }
                } catch (error) {
                    logger.error("Error in SalesOrder/Opportunity search", { stack: error.stack });
                }
                pushUniqueResult({
                    id: result.id,
                    name: formatCustomerDisplayName(result),
                    phone: result.phone ?? '',
                    homephone: result.homephone ?? '',
                    mobilephone: result.mobilephone ?? '',
                    altphone: result.altphone ?? '',
                    additionalInfo: {
                        ...(salesOrders.length > 0 ? { salesorder: salesOrders } : {}),
                        ...(opportunities.length > 0 ? { opportunity: opportunities } : {})
                    },
                    type: 'custjob'
                });
            }
        }
    }
    return {
        successful: true,
        matchedContactInfo
    };
}

async function createCallLog({ user, contactInfo, authHeader, callLog, additionalSubmission, aiNote, transcript, composedLogDetails }) {

    try {
        const title = callLog.customSubject ?? `${callLog.direction} Call ${callLog.direction === 'Outbound' ? 'to' : 'from'} ${contactInfo.name}`;
        const oneWorldEnabled = user?.platformAdditionalInfo?.oneWorldEnabled;
        const subsidiaryId = user.platformAdditionalInfo?.subsidiaryId;
        let callStartTime = moment(callLog.startTime).toISOString();
        let startTimeSLot = moment(callLog.startTime).format('HH:mm');
        try {
            const getTimeZoneUrl = `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_gettimezone&deploy=customdeploy_gettimezone`;
            const timeZoneResponse = await axios.get(getTimeZoneUrl, {
                headers: { 'Authorization': authHeader }
            });
            const timeZone = timeZoneResponse?.data?.userTimezone;
            callStartTime = moment(moment(callLog.startTime).toISOString()).tz(timeZone);

            startTimeSLot = callStartTime.format('HH:mm');

        } catch (error) {
            logger.error("Error in getting timezone", { stack: error.stack });
        }
        const callEndTime = (callLog.duration === 'pending') ? moment(callStartTime) : moment(callStartTime).add(callLog.duration, 'seconds');
        let endTimeSlot = callEndTime.format('HH:mm');
        if (startTimeSLot === endTimeSlot) {
            //If Start Time and End Time are same, then add 1 minute to End Time because endTime can not be less or equal to startTime
            endTimeSlot = callEndTime.add(1, 'minutes').format('HH:mm');
        }
        let isMessageBodyTooLong = false;
        if (!!transcript && composedLogDetails.length > 3400) {
            composedLogDetails = truncateAiTranscript({ composedLogDetails, transcript });
            isMessageBodyTooLong = true;
        }
        if (user.userSettings?.addCallLogDateTime?.value ?? true) {
            composedLogDetails = await overrideDateTimeInComposedLogDetails({ composedLogDetails, startTime: callStartTime });
        }
        let postBody: any = {
            title: title,
            phone: contactInfo?.phoneNumber || '',
            priority: "MEDIUM",
            status: "COMPLETE",
            startDate: callStartTime.format('YYYY-MM-DD'),
            startTime: startTimeSLot,
            endTime: endTimeSlot,
            timedEvent: true,
            message: composedLogDetails,
            completedDate: callEndTime.format('YYYY-MM-DD')
        };
        if (contactInfo.type?.toUpperCase() === 'CONTACT') {
            const contactInfoRes = await axios.get(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/contact/${contactInfo.id}`, {
                headers: { 'Authorization': authHeader }
            });
            postBody.contact = { id: contactInfo.id };
            postBody.company = { id: contactInfoRes.data?.company?.id };
            if (!contactInfoRes.data?.company?.id) {
                let companyId = undefined;
                const companyInfo = await axios.post(
                    `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
                    {
                        q: `SELECT * FROM customer WHERE companyName = 'RingCentral_CRM_Extension_Placeholder_Company'`
                    },
                    {
                        headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
                    }
                )
                if (companyInfo.data.count > 0 && companyInfo.data.items[0].companyname === 'RingCentral_CRM_Extension_Placeholder_Company') {
                    companyId = companyInfo.data.items[0].id;
                }
                else {
                    let companyPostBody: any = {
                        companyName: 'RingCentral_CRM_Extension_Placeholder_Company',
                        isPerson: false,
                        comments: "This company was created automatically by the RingCentral App Connect. Feel free to edit, or associate this company's contacts to more appropriate records.",
                    };
                    if (oneWorldEnabled !== undefined && oneWorldEnabled === true) {
                        companyPostBody.subsidiary = { id: subsidiaryId };
                    }
                    const createCompany = await axios.post(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/customer`,
                        companyPostBody
                        ,
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
                        });
                    companyId = extractIdFromUrl(createCompany.headers.location)
                }
                const patchBody = {
                    company: { id: companyId }
                }
                await axios.patch(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/contact/${contactInfo.id}`, patchBody, {
                    headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }

                });
                postBody.company = {
                    id: companyId
                };
            }
        } else if (contactInfo.type === 'custjob' || contactInfo.type === 'vendor') {
            postBody.company = { id: contactInfo.id };
        }
        if (additionalSubmission && (additionalSubmission.salesorder || additionalSubmission.opportunity)) {
            if (additionalSubmission.salesorder) {
                postBody.transaction = { id: Number(additionalSubmission.salesorder), type: 'salesorder' };
            } else if (additionalSubmission.opportunity) {
                postBody.transaction = { id: Number(additionalSubmission.opportunity), type: 'opportunity' };
            }
        }
        const addLogRes = await axios.post(
            `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/phonecall`,
            postBody,
            {
                headers: { 'Authorization': authHeader }
            });
        const callLogId = extractIdFromUrl(addLogRes.headers.location);
        if (isMessageBodyTooLong) {
            try {
                await attachFileWithPhoneCall({ callLogId, transcript, authHeader, user, fileName: title });
            } catch (error) {
                logger.error("Error in attaching file with phone call", { stack: error.stack });
            }
        }
        return {
            logId: callLogId,
            returnMessage: {
                message: 'Call logged',
                messageType: 'success',
                ttl: 2000
            }
        };
    } catch (error) {
        let errorMessage = netSuiteErrorDetails(error, "Error logging call");
        if (errorMessage.includes("'Subsidiary' was not found.")) {
            errorMessage = errorMessage + " OR Permission violation: You need the 'Lists -> Subsidiaries -> View' permission to access this page. "
        }
        /* We receive this error which is not understabdle for customer Invalid value for the resource or sub-resource field 'company'.
         Provide a valid value.
         */
        if (errorMessage.includes("Invalid value for the resource or sub-resource field 'company'")) {
            errorMessage = "No company is associated with this contact. Log in to NetSuite and link the contact to a company.";
        }
        return {
            returnMessage: {
                messageType: 'warning',
                message: errorMessage,
                details: [
                    {
                        title: 'Details',
                        items: [
                            {
                                id: '1',
                                type: 'text',
                                text: `There was an error in creating an activity entry for this phone call in NetSuite. If issues persist, please contact your NetSuite administrator.`
                            }
                        ]
                    }
                ],
                ttl: 60000
            }
        }

    }

}

async function getCallLog({ user, callLogId, authHeader }) {
    try {
        const getLogRes = await axios.get(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/phonecall/${callLogId}`,
            {
                headers: { 'Authorization': authHeader }
            });
        let note = getLogRes.data.message.split('- Note: ')[1];
        // const note = getLogRes.data?.message.includes('Call recording link') ?
        //     getLogRes.data?.message.split('Note: ')[1].split('\nCall recording link')[0] :
        //     getLogRes.data?.message.split('Note: ')[1].split('\n\n--- Created via RingCentral App Connect')[0];
        note = note?.replace(/\n- Summary: .*/, '');
        note = note?.replace(/\n- Contact Number: .*/, '');
        note = note?.replace(/\n- Result: .*/, '');
        note = note?.replace(/\n- Date\/Time: .*/, '');
        note = note?.replace(/\n- Duration: .*/, '');
        note = note?.replace(/\n- Call recording link: .*/, '');
        note = note?.replace(/\n- Session Id: .*/, '');
        note = note?.replace(/- SalesOrderNoteUrl:.*SalesOrderId:.*\n?/g, '').trim();
        note = note?.replace(/- OpportunityNoteUrl:.*OpportunityId:.*\n?/g, '').trim();
        note = note?.replace("Sales Order Call Logs (Do Not Edit)", '').trim();
        note = note?.replace("Opportunity Call Logs (Do Not Edit)", '').trim();
        note = note?.replace(/\n- Transcript:[\s\S]*?--- END\n?/g, '').trim();
        note = note?.replace(/\n- AI Note:[\s\S]*?--- END\n?/g, '').trim();
        return {
            callLogInfo: {
                subject: getLogRes.data.title,
                note,
                fullBody: getLogRes?.data?.message,
                fullLogResponse: getLogRes.data,
                additionalSubmission: {}
            },
            returnMessage: {
            }
        }
    } catch (error) {
        const errorMessage = netSuiteErrorDetails(error, "Error loading call log");
        return {
            returnMessage: {
                messageType: 'warning',
                message: errorMessage,
                details: [
                    {
                        title: 'Details',
                        items: [
                            {
                                id: '1',
                                type: 'text',
                                text: `There was an error loading an activity entry for this phone call in NetSuite. If issues persist, please contact your NetSuite administrator.`
                            }
                        ]
                    }
                ],
                ttl: 60000
            }
        }
    }

}

async function updateCallLog({ user, existingCallLog, authHeader, subject, note, startTime, duration, transcript, composedLogDetails }) {
    try {
        const existingLogId = existingCallLog.thirdPartyLogId;

        let patchBody: any = { title: subject };
        let callStartTime = moment(moment(startTime).toISOString());
        let startTimeSLot = moment(startTime).format('HH:mm');
        if (startTime !== undefined && duration !== undefined) {
            try {
                const getTimeZoneUrl = `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_gettimezone&deploy=customdeploy_gettimezone`;
                const timeZoneResponse = await axios.get(getTimeZoneUrl, {
                    headers: { 'Authorization': authHeader }
                });
                const timeZone = timeZoneResponse?.data?.userTimezone;
                callStartTime = moment(moment(startTime).toISOString()).tz(timeZone);
                startTimeSLot = callStartTime.format('HH:mm');

            } catch (error) {
                logger.error("Error in getting timezone in updateCallLog", { stack: error.stack });
            }
            const callEndTime = moment(callStartTime).add(duration, 'seconds');
            let endTimeSlot = callEndTime.format('HH:mm');
            if (startTimeSLot === endTimeSlot) {
                //If Start Time and End Time are same, then add 1 minute to End Time because endTime can not be less or equal to startTime
                endTimeSlot = callEndTime.add(1, 'minutes').format('HH:mm');
            }
            patchBody.startDate = callStartTime;
            patchBody.startTime = startTimeSLot;
            patchBody.endTime = endTimeSlot;
        }

        let isMessageBodyTooLong = false;
        if (!!transcript && (composedLogDetails.length) > 3400) {
            composedLogDetails = truncateAiTranscript({ composedLogDetails, transcript });
            isMessageBodyTooLong = true;
        }
        if (user.userSettings?.addCallLogDateTime?.value ?? true) {
            composedLogDetails = await overrideDateTimeInComposedLogDetails({ composedLogDetails, startTime: callStartTime });
        }
        patchBody.message = composedLogDetails;
        await axios.patch(
            `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/phoneCall/${existingLogId}`,
            patchBody,
            {
                headers: { 'Authorization': authHeader }
            });
        if (isMessageBodyTooLong && !!subject) {
            try {
                await attachFileWithPhoneCall({ callLogId: existingLogId, transcript, authHeader, user, fileName: subject });
            } catch (error) {
                logger.error("Error in attaching file with phone call", { stack: error.stack });
            }
        }
        return {
            updatedNote: note,
            returnMessage: {
                message: 'Call log updated',
                messageType: 'success',
                ttl: 2000
            }
        };
    } catch (error) {
        logger.error("Error in updating call log", { stack: error.stack });
        return {
            successful: false,
            returnMessage: {
                message: 'Error updating call log',
                messageType: 'warning',
                ttl: 3000
            }
        };
    }
}

async function createMessageLog({ user, contactInfo, correspondents, sharedSMSLogContent, authHeader, message, additionalSubmission, recordingLink, faxDocLink }) {
    try {
        let logBody = '';
        let title = '';
        // Case: shared SMS
        if (sharedSMSLogContent?.body && sharedSMSLogContent?.subject) {
            logBody = sharedSMSLogContent.body;
            title = sharedSMSLogContent.subject;
        }
        // Case: normal SMS
        else {
            const userName = user?.dataValues?.platformAdditionalInfo?.name ?? 'NetSuiteCRM';
            const messageLogDateFormat = resolveMessageLogDateFormat(user.userSettings);
            const messageType = recordingLink ? 'Voicemail' : (faxDocLink ? 'Fax' : 'SMS');
            switch (messageType) {
                case 'SMS':
                    title = `SMS conversation with ${contactInfo.name} - ${moment(message.creationTime).format(messageLogDateFormat.date)}`;
                    logBody =
                        '\nConversation summary\n' +
                        `${moment(message.creationTime).format(messageLogDateFormat.date)}\n` +
                        'Participants\n' +
                        `    ${userName}\n` +
                        `    ${contactInfo.name}\n` +
                        `${(correspondents ?? []).map(c => `    ${c[0]?.name ?? 'Unknown'}`).join('\n')}` +
                        '\nConversation(1 messages)\n' +
                        'BEGIN\n' +
                        '------------\n' +
                        `${message.direction === 'Inbound' ? `${contactInfo.name} (${contactInfo?.phoneNumber})` : userName} ${moment(message.creationTime).format(messageLogDateFormat.time)}\n` +
                        `${message.subject}\n\n` +
                        '------------\n' +
                        'END\n\n' +
                        '--- Created via RingCentral App Connect';
                    break;
                case 'Voicemail':
                    const decodedRecordingLink = decodeURIComponent(recordingLink);
                    title = `Voicemail left by ${contactInfo.name} - ${moment(message.creationTime).format(messageLogDateFormat.date)}`;
                    logBody = `Voicemail recording link: ${decodedRecordingLink} \n\n--- Created via RingCentral App Connect`;
                    break;
                case 'Fax':
                    title = `Fax document sent from ${contactInfo.name} - ${moment(message.creationTime).format(messageLogDateFormat.date)}`;
                    logBody = `Fax document link: ${faxDocLink} \n\n--- Created via RingCentral App Connect`;
                    break;
            }
        }
        const postBody: any = {
            data: {
                title: title,
                message: logBody,
                phone: contactInfo?.phoneNumber || '',
                status: "COMPLETE",
            }

        }
        if (contactInfo.type?.toUpperCase() === 'CONTACT') {
            const contactInfoRes = await axios.get(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/contact/${contactInfo.id}`, {
                headers: { 'Authorization': authHeader }
            });
            postBody.data.contact = { id: contactInfo.id };
            postBody.data.company = { id: contactInfoRes.data?.company?.id };
        } else if (contactInfo.type === 'custjob') {
            postBody.data.company = { id: contactInfo.id };
        }
        const addLogRes = await axios.post(
            `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/phonecall`,
            postBody.data,
            {
                headers: { 'Authorization': authHeader }
            });
        const callLogId = extractIdFromUrl(addLogRes.headers.location);
        if (additionalSubmission && additionalSubmission.salesorder) {
            try {
                const createUserNotesUrl = `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_createusernotes&deploy=customdeploy_createusernotes`;
                const postBody = {
                    salesOrderId: additionalSubmission.salesorder,
                    noteTitle: title,
                    noteText: logBody
                };
                await axios.post(createUserNotesUrl, postBody, {
                    headers: { 'Authorization': authHeader }
                });
            } catch (error) {
                logger.error("Error in logging calls against salesOrder", { stack: error.stack });
            }
        }
        return {
            logId: callLogId,
            returnMessage: {
                message: 'Message logged',
                messageType: 'success',
                ttl: 1000
            }
        };
    } catch (error) {
        const errorMessage = netSuiteErrorDetails(error, "Error logging text message");
        return {
            returnMessage: {
                messageType: 'warning',
                message: errorMessage,
                details: [
                    {
                        title: 'Details',
                        items: [
                            {
                                id: '1',
                                type: 'text',
                                text: `There was an error in creating an activity entry for this SMS conversation in NetSuite. If issues persist, please contact your NetSuite administrator.`
                            }
                        ]
                    }
                ],
                ttl: 60000
            }
        }
    }
}

async function updateMessageLog({ user, contactInfo, sharedSMSLogContent, existingMessageLog, message, authHeader, contactNumber }) {
    try {
        const existingLogId = existingMessageLog.thirdPartyLogId.split('.')[0];
        let logBody = '';
        let patchBody = {};
        // Case: shared SMS
        if (sharedSMSLogContent?.body) {
            logBody = sharedSMSLogContent.body;
        }
        // Case: normal SMS
        else {
            const getLogRes = await axios.get(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/phonecall/${existingLogId}`,
                {
                    headers: { 'Authorization': authHeader }
                });
            const userName = user?.dataValues?.platformAdditionalInfo?.name ?? 'NetSuiteCRM';
            logBody = getLogRes.data.message;
            const originalNote = logBody.split('BEGIN\n------------\n')[1];
            const endMarker = '------------\nEND';
            const messageLogDateFormat = resolveMessageLogDateFormat(user.userSettings);
            const newMessageLog =
                `${message.direction === 'Inbound' ? `${contactInfo.name} (${contactInfo?.phoneNumber})` : userName} ${moment(message.creationTime).format(messageLogDateFormat.time)}\n` +
                `${message.subject}\n\n`;
            logBody = logBody.replace(endMarker, `${newMessageLog}${endMarker}`);

            const regex = RegExp('Conversation.(.*) messages.');
            const matchResult = regex.exec(logBody);
            logBody = logBody.replace(matchResult[0], `Conversation(${parseInt(matchResult[1]) + 1} messages)`);
        }
        const patchLogRes = await axios.patch(
            `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/phoneCall/${existingLogId}`,
            {
                message: logBody
            },
            {
                headers: { 'Authorization': authHeader }
            });
        return {
            logId: existingLogId,
            returnMessage: {
                message: 'Message log updated',
                messageType: 'success',
                ttl: 3000
            }
        };
    } catch (error) {
        const errorMessage = netSuiteErrorDetails(error, "Error updating activity");
        return {
            returnMessage: {
                messageType: 'warning',
                message: errorMessage,
                details: [
                    {
                        title: 'Details',
                        items: [
                            {
                                id: '1',
                                type: 'text',
                                text: `There was an error in updating the activity entry for this SMS conversation in NetSuite. If issues persist, please contact your NetSuite administrator.`
                            }
                        ]
                    }
                ],
                ttl: 60000
            }
        }
    }
}

async function createContact({ user, authHeader, phoneNumber, newContactName, newContactType }) {
    // Server-side logging can request a placeholder even after an empty lookup.
    if (!hasMinimumPhoneDigits(phoneNumber)) {
        return {
            returnMessage: {
                messageType: 'warning',
                message: 'NetSuite requires a phone number with at least seven digits.',
                ttl: 5000
            }
        };
    }
    try {
        const nameParts = splitName(newContactName);
        let contactId = 0;
        const subsidiaryId = user.platformAdditionalInfo?.subsidiaryId;
        const oneWorldEnabled = user?.platformAdditionalInfo?.oneWorldEnabled;
        let displayMessage = "New Contact";
        switch (newContactType) {
            case 'contact':
                let companyId = 0;
                try {
                    const companyInfo = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
                        {
                            q: `SELECT * FROM customer WHERE companyName = 'RingCentral_CRM_Extension_Placeholder_Company'`
                        },
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
                        }
                    )
                    if (companyInfo.data.count > 0 && companyInfo.data.items[0].companyname === 'RingCentral_CRM_Extension_Placeholder_Company') {
                        companyId = companyInfo.data.items[0].id;
                    }
                    else {
                        let companyPostBody: any = {
                            companyName: 'RingCentral_CRM_Extension_Placeholder_Company',
                            entityId: 'RingCentral_CRM_Extension_Placeholder_Company',
                            isPerson: false,
                            comments: "This company was created automatically by the RingCentral App Connect. Feel free to edit, or associate this company's contacts to more appropriate records.",
                        };
                        if (oneWorldEnabled !== undefined && oneWorldEnabled === true) {
                            companyPostBody.subsidiary = { id: subsidiaryId };
                        }
                        const createCompany = await axios.post(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/customer`,
                            companyPostBody
                            ,
                            {
                                headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
                            });
                        companyId = extractIdFromUrl(createCompany.headers.location);
                    }
                    const contactPayLoad: any = {
                        firstName: nameParts.firstName,
                        middleName: nameParts.middleName,
                        lastName: nameParts.lastName,
                        phone: phoneNumber || '',
                        company: { id: companyId }
                    };
                    if (oneWorldEnabled !== undefined && oneWorldEnabled === true) {
                        contactPayLoad.subsidiary = { id: subsidiaryId };
                    }
                    const createContactRes = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/contact`,
                        contactPayLoad
                        ,
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
                        });
                    contactId = extractIdFromUrl(createContactRes.headers.location);
                    displayMessage = 'The new contact is created under a placeholder company, please click "View contact details" to check out';
                    break;
                } catch (error) {
                    return {
                        contactInfo: {
                            id: contactId,
                            name: newContactName
                        },
                        returnMessage: {
                            message: netSuiteErrorDetails(error, "Error creating contact"),
                            messageType: 'warning',
                            details: [
                                {
                                    title: 'Details',
                                    items: [
                                        {
                                            id: '1',
                                            type: 'text',
                                            text: `A contact with the phone number ${phoneNumber} could not be created. Make sure you have permission to create contacts in NetSuite, and that the contact you are creating is not a duplicate.`
                                        }
                                    ]
                                }
                            ],
                            ttl: 3000
                        }
                    }
                }
            case 'custjob':
                const lastName = nameParts.lastName.length > 0 ? nameParts.lastName : nameParts.firstName;
                const customerPayLoad: any = {
                    firstName: nameParts.firstName,
                    middleName: nameParts.middleName,
                    lastName: lastName,
                    entityId: nameParts.firstName + " " + lastName,
                    phone: phoneNumber || '',
                    isPerson: true

                };
                if (oneWorldEnabled !== undefined && oneWorldEnabled === true) {
                    customerPayLoad.subsidiary = { id: subsidiaryId };
                }
                try {
                    const createCustomerRes = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/customer`,
                        customerPayLoad
                        ,
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
                        });
                    contactId = extractIdFromUrl(createCustomerRes.headers.location);
                    displayMessage = 'Customer created';
                    break;
                } catch (error) {
                    return {
                        contactInfo: {
                            id: contactId,
                            name: newContactName
                        },
                        returnMessage: {
                            message: netSuiteErrorDetails(error, "Error creating customer"),
                            messageType: 'warning',
                            details: [
                                {
                                    title: 'Details',
                                    items: [
                                        {
                                            id: '1',
                                            type: 'text',
                                            text: `NetSuite was unable to create an activity entry for the Customer named ${newContactName}. If this issues persists, please contact your NetSuite administrator. `
                                        }
                                    ]
                                }
                            ],
                            ttl: 3000
                        }
                    }
                }
            case 'vendor':
                const vLastName = nameParts.lastName.length > 0 ? nameParts.lastName : nameParts.firstName;
                const vendorPayload: any = {
                    firstName: nameParts.firstName,
                    middleName: nameParts.middleName,
                    lastName: vLastName,
                    entityId: nameParts.firstName + " " + vLastName,
                    phone: phoneNumber || '',
                    isPerson: true
                };
                if (oneWorldEnabled !== undefined && oneWorldEnabled === true) {
                    vendorPayload.subsidiary = { id: subsidiaryId };
                }
                try {
                    const createVendorRes = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/vendor`,
                        vendorPayload,
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
                        }
                    );
                    contactId = extractIdFromUrl(createVendorRes.headers.location);
                    displayMessage = 'Vendor created';
                    break;
                } catch (error) {
                    return {
                        contactInfo: {
                            id: contactId,
                            name: newContactName
                        },
                        returnMessage: {
                            message: netSuiteErrorDetails(error, "Error creating vendor"),
                            messageType: 'warning',
                            details: [
                                {
                                    title: 'Details',
                                    items: [
                                        {
                                            id: '1',
                                            type: 'text',
                                            text: `NetSuite was unable to create an activity entry for the Vendor named ${newContactName}. If this issues persists, please contact your NetSuite administrator.`
                                        }
                                    ]
                                }
                            ],
                            ttl: 3000
                        }
                    }
                }
            case 'lead':
                try {
                    // First, fetch lead customer status
                    const leadStatusQuery = `SELECT id, name FROM CustomerStatus WHERE stage = 'LEAD' AND isinactive = 'F' ORDER BY id ASC`;
                    const leadStatusResponse = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
                        {
                            q: leadStatusQuery
                        },
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
                        }
                    );

                    if (!leadStatusResponse.data.items || leadStatusResponse.data.items.length === 0) {
                        return {
                            contactInfo: {
                                id: 0,
                                name: newContactName
                            },
                            returnMessage: {
                                message: 'No lead customer status found',
                                messageType: 'warning',
                                details: [
                                    {
                                        title: 'Details',
                                        items: [
                                            {
                                                id: '1',
                                                type: 'text',
                                                text: `No active lead customer status found in NetSuite. Please create a lead customer status first.`
                                            }
                                        ]
                                    }
                                ],
                                ttl: 5000
                            }
                        };
                    }

                    // Use the first record ID as entity status
                    const leadStatusId = leadStatusResponse.data.items[0].id;

                    // Create the lead using customer endpoint with lead status
                    const lLastName = nameParts.lastName.length > 0 ? nameParts.lastName : nameParts.firstName;
                    const leadPayload: any = {
                        isPerson: true,
                        firstName: nameParts.firstName,
                        middleName: nameParts.middleName,
                        lastName: lLastName,
                        entityId: nameParts.firstName + " " + lLastName,
                        phone: phoneNumber || '',
                        entityStatus: { id: leadStatusId }
                    };

                    if (oneWorldEnabled !== undefined && oneWorldEnabled === true) {
                        leadPayload.subsidiary = { id: subsidiaryId.toString() };
                    }
                    const createLeadRes = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/customer`,
                        leadPayload,
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
                        }
                    );

                    contactId = extractIdFromUrl(createLeadRes.headers.location);
                    displayMessage = 'Lead created';
                    break;

                } catch (error) {
                    return {
                        contactInfo: {
                            id: 0,
                            name: newContactName
                        },
                        returnMessage: {
                            message: netSuiteErrorDetails(error, "Error creating lead"),
                            messageType: 'warning',
                            details: [
                                {
                                    title: 'Details',
                                    items: [
                                        {
                                            id: '1',
                                            type: 'text',
                                            text: `NetSuite was unable to create a lead named ${newContactName}. Please check your permissions and lead customer status configuration.`
                                        }
                                    ]
                                }
                            ],
                            ttl: 5000
                        }
                    };
                }
            case 'prospect':
                try {
                    // First, fetch prospect customer status
                    const prospectStatusQuery = `SELECT id, name FROM CustomerStatus WHERE stage = 'PROSPECT' AND isinactive = 'F' ORDER BY id ASC`;
                    const prospectStatusResponse = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
                        {
                            q: prospectStatusQuery
                        },
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
                        }
                    );

                    if (!prospectStatusResponse?.data?.items || prospectStatusResponse?.data?.items?.length === 0) {
                        return {
                            contactInfo: {
                                id: 0,
                                name: newContactName
                            },
                            returnMessage: {
                                message: 'No prospect customer status found',
                                messageType: 'warning',
                                details: [
                                    {
                                        title: 'Details',
                                        items: [
                                            {
                                                id: '1',
                                                type: 'text',
                                                text: `No active prospect customer status found in NetSuite. Please create a prospect customer status first.`
                                            }
                                        ]
                                    }
                                ],
                                ttl: 5000
                            }
                        };
                    }

                    // Use the first record ID as entity status
                    const prospectStatusId = prospectStatusResponse.data.items[0].id;

                    // Create the prospect using customer endpoint with prospect status
                    const pLastName = nameParts.lastName.length > 0 ? nameParts.lastName : nameParts.firstName;
                    const prospectPayload: any = {
                        isPerson: true,
                        firstName: nameParts.firstName,
                        middleName: nameParts.middleName,
                        lastName: pLastName,
                        entityId: nameParts.firstName + " " + pLastName,
                        phone: phoneNumber || '',
                        entityStatus: { id: prospectStatusId }
                    };

                    if (oneWorldEnabled !== undefined && oneWorldEnabled === true) {
                        prospectPayload.subsidiary = { id: subsidiaryId };
                    }

                    const createProspectRes = await axios.post(
                        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/customer`,
                        prospectPayload,
                        {
                            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
                        }
                    );

                    contactId = extractIdFromUrl(createProspectRes.headers.location);
                    displayMessage = 'Prospect created';
                    break;

                } catch (error) {
                    return {
                        contactInfo: {
                            id: 0,
                            name: newContactName
                        },
                        returnMessage: {
                            message: netSuiteErrorDetails(error, "Error creating prospect"),
                            messageType: 'warning',
                            details: [
                                {
                                    title: 'Details',
                                    items: [
                                        {
                                            id: '1',
                                            type: 'text',
                                            text: `NetSuite was unable to create a prospect named ${newContactName}. Please check your permissions and prospect customer status configuration.`
                                        }
                                    ]
                                }
                            ],
                            ttl: 5000
                        }
                    };
                }

        }
        // const displayMessage = newContactType === 'contact'
        //     ? 'The new contact is created under a placeholder company, please click "View contact details" to check out'
        //     : (newContactType === 'customer' ? 'Customer created' : 'Vendor created');
        return {
            contactInfo: {
                id: contactId,
                name: newContactName,
                type: newContactType
            },
            returnMessage: {
                message: displayMessage,
                messageType: 'success',
                ttl: 5000
            }
        }
    } catch (error) {
        const errorMessage = netSuiteErrorDetails(error, "Error creating contact");
        return {
            returnMessage: {
                messageType: 'warning',
                message: errorMessage,
                details: [
                    {
                        title: 'Details',
                        items: [
                            {
                                id: '1',
                                type: 'text',
                                text: `NetSuite was unable to create an activity entry for the ${newContactType} named ${newContactName}. If this issues persists, please contact your NetSuite administrator. `
                            }
                        ]
                    }
                ],
                ttl: 3000
            }
        }
    }
}


function splitName(fullName) {
    const parts = fullName.trim().split(/\s+/); // Split by one or more spaces
    const firstName = parts.shift() || "";
    const lastName = parts.pop() || "";
    const middleName = parts.join(" ");
    return { firstName, middleName, lastName };
}

function extractIdFromUrl(url) {
    const segments = url.split('/').filter(segment => segment !== ''); // Remove empty segments
    return segments.length > 0 ? segments[segments.length - 1] : 0; // Extract the ID from the URL
}
function netSuiteErrorDetails(error, message) {
    try {
        const data = error?.response?.data;
        let concatenatedErrorDetails = "";
        // Check if 'o:errorDetails' exists and is an array
        if (Array.isArray(data?.['o:errorDetails'])) {
            // Iterate through each element in 'o:errorDetails' and concatenate the 'detail' field
            data['o:errorDetails'].forEach(errorDetail => {
                concatenatedErrorDetails += errorDetail?.detail + " "; // Concatenating with a space
            });
            // Trim any trailing space from the concatenated string
            concatenatedErrorDetails = concatenatedErrorDetails.trim();
        }
        return concatenatedErrorDetails.length > 0 ? concatenatedErrorDetails : message;
    } catch (error) {
        logger.error("Error in netSuiteErrorDetails", { stack: error.stack });
        return message;
    }
}

function upsertNetSuiteUserNoteUrl({ body, userNoteUrl, salesOrderId }) {
    const salesOrderText = "Sales Order Call Logs (Do Not Edit)";
    if (!(body.includes(salesOrderText))) {
        body += `\n\n ${salesOrderText}`;
    }
    const salesOrderNoteUrlRegex = RegExp('- SalesOrderNoteUrl: (.+?)\n');
    if (salesOrderNoteUrlRegex.test(body)) {
        body = body.replace(salesOrderNoteUrlRegex, `- SalesOrderNoteUrl: ${userNoteUrl} SalesOrderId: ${salesOrderId}\n`);
    } else {
        body += `\n- SalesOrderNoteUrl: ${userNoteUrl} SalesOrderId: ${salesOrderId}`;
    }
    return body;
}

function upsertNetSuiteOpportunityNoteUrl({ body, opportunityNoteUrl, opportunityId }) {
    const opportunityText = "Opportunity Call Logs (Do Not Edit)";
    if (!(body.includes(opportunityText))) {
        body += `\n\n ${opportunityText}`;
    }
    const opportunityNoteUrlRegex = RegExp('- OpportunityNoteUrl: (.+?)\n');
    if (opportunityNoteUrlRegex.test(body)) {
        body = body.replace(opportunityNoteUrlRegex, `- OpportunityNoteUrl: ${opportunityNoteUrl} OpportunityId: ${opportunityId}\n`);
    } else {
        body += `\n- OpportunityNoteUrl: ${opportunityNoteUrl} OpportunityId: ${opportunityId}`;
    }
    return body;
}

async function findSalesOrdersAgainstContact({ user, authHeader, contactId }) {
    const salesOrderQuery = `SELECT * FROM transaction WHERE entity = ${contactId} AND type='SalesOrd' ORDER BY createddate desc`;
    const salesOrderInfo = await axios.post(
        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
        {
            q: salesOrderQuery
        },
        {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
        });
    return salesOrderInfo;
}

async function findOpportunitiesAgainstContact({ user, authHeader, contactId }) {
    const opportunityQuery = `SELECT * FROM transaction WHERE entity = ${contactId} AND type='Opprtnty' ORDER BY createddate desc`;
    const opportunityInfo = await axios.post(
        `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`,
        {
            q: opportunityQuery
        },
        {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'transient' }
        });
    return opportunityInfo;
}

function getThreeYearsBeforeDate() {
    const date = new Date();
    date.setFullYear(date.getFullYear() - 3);
    date.setHours(0, 0, 0, 0);
    return date.toISOString().slice(0, 10) + " 00:00:00"; //Date formate 2022-04-03 00:00:00
};

function extractNoteIdFromNote({ note, targetSalesOrderId }) {
    // Extract the userNoteUrl from the string
    try {
        const regex = /SalesOrderNoteUrl:\s*(https?:\/\/[^\s]+)\s+SalesOrderId:\s*(\d+)/g;
        let match;
        while ((match = regex.exec(note)) !== null) {
            const url = match[1];
            const salesOrderId = match[2];

            if (salesOrderId === targetSalesOrderId.toString()) {
                const idMatch = url.match(/id=(\d+)/);
                if (idMatch) {
                    return idMatch[1]; // return the id from URL
                }
            }
        }
        return undefined; // if not found
    } catch (error) {
        logger.error("Error in extractNoteIdFromNote", { stack: error.stack });
        return undefined;
    }

}

function extractNoteIdFromOpportunityNote({ note, targetOpportunityId }) {
    // Extract the userNoteUrl from the string
    try {
        const regex = /OpportunityNoteUrl:\s*(https?:\/\/[^\s]+)\s+OpportunityId:\s*(\d+)/g;
        let match;
        while ((match = regex.exec(note)) !== null) {
            const url = match[1];
            const opportunityId = match[2];

            if (opportunityId === targetOpportunityId.toString()) {
                const idMatch = url.match(/id=(\d+)/);
                if (idMatch) {
                    return idMatch[1]; // return the id from URL
                }
            }
        }
        return undefined; // if not found
    } catch (error) {
        logger.error("Error in extractNoteIdFromOpportunityNote", { stack: error.stack });
        return undefined;
    }

}

function sanitizeNote({ note }) {
    // Remove both sales order and opportunity sections
    note = note?.replace(/- SalesOrderNoteUrl:.*SalesOrderId:.*\n?/g, '').trim();
    note = note?.replace(/- OpportunityNoteUrl:.*OpportunityId:.*\n?/g, '').trim();
    note = note?.replace("Sales Order Call Logs (Do Not Edit)", '').trim();
    note = note?.replace("Opportunity Call Logs (Do Not Edit)", '').trim();
    return note;
}
const buildContactSearchCondition = (fields, numberToQuery, overridingFormat) => {
    if (overridingFormat !== '') {
        return fields.map(field => `${field}='${numberToQuery}'`).join(' OR ');
    } else {
        return fields.map(field =>
            `REGEXP_REPLACE(${field}, '[^0-9]', '') LIKE '%${numberToQuery}'`
        ).join(' OR ');
    }
};

async function attachFileWithPhoneCall({ callLogId, transcript, authHeader, user, fileName }) {
    const folderName = "App Connect Phone Calls";
    // Check if folder exists, if not create it
    const folderResponde = await axios.get(
        `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_getappconnectfolderbyname&deploy=customdeploy_getappconnectfolderbyname&name=${folderName}`,
        {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
        }
    );
    let folderId = undefined;
    // If folder does not exist, create it
    if (folderResponde.data.success === false && folderResponde.data.message.includes("No folder found with name")) {
        const createFolderRes = await axios.post(
            `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_createappconnectfolder&deploy=customdeploy_createappconnectfolder`,
            {
                folderName: folderName
            },
            {
                headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
            }
        );
        folderId = createFolderRes.data.folderId;
    } else if (folderResponde.data.success === true) {
        folderId = folderResponde?.data?.results?.length > 0 ? folderResponde.data.results[0].id : undefined;
    }
    /**
     * If folderId is still undefined, it means folder creation failed or folder was not found.
     * If folder exist or created successfully, proceed to create file and attach it to the phone call log.
     */
    if (folderId) {
        const fileResponse = await axios.post(
            `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_createappconnectfile&deploy=customdeploy_createappconnectfile`,
            {
                folderId: folderId,
                fileName: fileName + " " + callLogId,
                content: transcript,
                note: "This file was generated via RingCentral App Connect"
            },
            {
                headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
            }
        );
        await axios.post(
            `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_attachfilewithphonecalls&deploy=customdeploy_attachfilewithphonecalls`,
            {
                phoneCallId: callLogId,
                fileId: fileResponse.data.fileId
            },
            {
                headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
            }
        );
    }
}

function truncateAiTranscript({ composedLogDetails, transcript }) {
    const transcriptRegex = RegExp('- Transcript:([\\s\\S]*?)--- END');
    if (transcriptRegex.test(composedLogDetails)) {
        composedLogDetails = composedLogDetails.replace(transcriptRegex, `- Transcript:\n${transcript}\n--- END`);
    } else {
        composedLogDetails += `- Transcript:\n${transcript}\n--- END\n`;
    }
    try {
        if (composedLogDetails.length > 3400) {
            // Calculate available space for transcript
            const bodyWithoutTranscript = composedLogDetails.replace(/- Transcript:[\s\S]*?--- END\n?/, '');
            const availableSpace = 3400 - bodyWithoutTranscript.length - '- Transcript:\n\n--- END\n'.length - 'Transcript too large. To view the whole transcript, Goto Communictaion and open attach file.\n'.length;
            // Truncate transcript and add message
            const truncatedTranscript = transcript.substring(0, availableSpace) + '\n\nTranscript too large. To view the whole transcript, Goto Communictaion and open attach file.';
            composedLogDetails = bodyWithoutTranscript + `\n- Transcript:\n${truncatedTranscript}\n--- END\n`;
        }

    } catch (error) {
        logger.error("Error in upsertTranscript", { stack: error.stack });
    }
    return composedLogDetails;
}

async function overrideDateTimeInComposedLogDetails({ composedLogDetails, startTime }) {
    try {
        const formattedDateTime = moment(startTime).format('YYYY-MM-DD hh:mm:ss A');
        const dateTimeRegex = /^- Date\/Time:.*$/m;
        if (dateTimeRegex.test(composedLogDetails)) {
            composedLogDetails = composedLogDetails.replace(dateTimeRegex, `- Date/Time: ${formattedDateTime}`);
        }
    } catch (error) {
        logger.error("Error in overrideDateTimeInComposedLogDetails", { stack: error.stack });
    }
    return composedLogDetails;
}

function getNetSuiteRestletsBaseUrl({ user }) {
    const account = user?.hostname?.split(".")?.[0];
    return account ? `https://${account}.restlets.api.netsuite.com` : null;
}


function parseNetSuiteDateTimeToUtcIso({ dateStr, timeStr, timezoneOffset }) {
    if (!dateStr || !timeStr) return null;
    // NetSuite can return either:
    // - Restlet list formats: "3/17/2026" + "3:00 am"
    // - SuiteTalk record formats: "2026-05-20" + "09:00:00"
    const base = moment(
        `${dateStr} ${timeStr}`,
        [
            'M/D/YYYY h:mm a',
            'MM/DD/YYYY h:mm a',
            'YYYY-MM-DD HH:mm:ss',
            'YYYY-MM-DD H:mm:ss',
            'YYYY-MM-DD HH:mm',
            'YYYY-MM-DD H:mm'
        ],
        true
    );
    if (!base.isValid()) return null;
    const offset = (typeof timezoneOffset === 'string' && timezoneOffset.trim()) ? timezoneOffset.trim() : null;
    const withOffset = offset ? base.utcOffset(offset, true) : base;
    return withOffset.utc().toISOString();
}

function computeDurationMinutes({ startDate, startTime, endTime, timezoneOffset }) {
    if (!startDate || !startTime || !endTime) return 0;
    const formats = [
        'M/D/YYYY h:mm a',
        'MM/DD/YYYY h:mm a',
        'YYYY-MM-DD HH:mm:ss',
        'YYYY-MM-DD H:mm:ss',
        'YYYY-MM-DD HH:mm',
        'YYYY-MM-DD H:mm'
    ];
    const start = moment(`${startDate} ${startTime}`, formats, true);
    const end = moment(`${startDate} ${endTime}`, formats, true);
    if (!start.isValid() || !end.isValid()) return 0;
    const offset = (typeof timezoneOffset === 'string' && timezoneOffset.trim()) ? timezoneOffset.trim() : null;
    const startWithOffset = offset ? start.utcOffset(offset, true) : start;
    let endWithOffset = offset ? end.utcOffset(offset, true) : end;
    if (endWithOffset.isSameOrBefore(startWithOffset)) {
        endWithOffset = endWithOffset.add(1, 'day');
    }
    return Math.max(0, Math.round(endWithOffset.diff(startWithOffset, 'minutes', true)));
}

function stripHtmlToPlainText(input) {
    if (input == null) return '';
    const raw = `${input}`;
    // NetSuite sometimes sends HTML in description fields (e.g. <br />).
    const withBreaks = raw.replace(/<\s*br\s*\/?\s*>/gi, '\n');
    const withoutTags = withBreaks.replace(/<\/?[^>]+>/g, '');
    const unescaped = withoutTags
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'");
    return unescaped
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function normalizeNetSuiteCalendarEventToAppointment({ calendarEvent, timezoneOffset }) {
    const id = calendarEvent?.id != null ? `${calendarEvent.id}` : null;
    const attendeeList = Array.isArray(calendarEvent?.attendees) ? calendarEvent.attendees : [];
    const attendeeRecordItems = Array.isArray(calendarEvent?.attendee?.items) ? calendarEvent.attendee.items : [];
    const attendeeFromRecord = attendeeRecordItems
        .map(i => i?.attendee ?? i)
        .filter(Boolean);

    const attendees = [...attendeeList, ...attendeeFromRecord]
        .map(a => (a?.id != null ? { id: `${a.id}`, name: a?.name ?? '', type: a?.type ?? '' } : null))
        .filter(Boolean);

    const startTimeUtc = parseNetSuiteDateTimeToUtcIso({
        dateStr: calendarEvent?.startDate,
        timeStr: calendarEvent?.startTime,
        timezoneOffset
    });
    const durationMinutes = computeDurationMinutes({
        startDate: calendarEvent?.startDate,
        startTime: calendarEvent?.startTime,
        endTime: calendarEvent?.endTime,
        timezoneOffset
    });

    return {
        thirdPartyAppointmentId: id,
        id,
        title: calendarEvent?.title ?? '',
        description: stripHtmlToPlainText(calendarEvent?.description ?? calendarEvent?.message ?? ''),
        startTimeUtc,
        durationMinutes,
        status: calendarEvent?.status?.id ?? calendarEvent?.status,
        contactId: '',
        attendees
    };
}

function buildNetSuiteCalendarEventBodyFromAppointmentPayload({ payload, timezoneOffset }) {
    const startAt = payload?.startTimeUtc ?? payload?.startTime ?? null;
    const durationMinutes = Number(payload?.durationMinutes ?? 0);
    const start = startAt ? moment(startAt) : null;
    const end = (start && Number.isFinite(durationMinutes)) ? moment(startAt).add(durationMinutes, 'minutes') : null;

    const applyOffset = (m) => {
        const offset = (typeof timezoneOffset === 'string' && timezoneOffset.trim()) ? timezoneOffset.trim() : null;
        return offset ? m.clone().utcOffset(offset, true) : m;
    };

    const localStart = start ? applyOffset(start) : null;
    const localEnd = end ? applyOffset(end) : null;

    const toAttendee = (a) => {
        if (!a) return null;
        if (typeof a === 'string' || typeof a === 'number') return { id: `${a}` };
        if (typeof a === 'object') {
            if (a.id == null) return null;
            return {
                id: `${a.id}`,
                ...(a.type != null ? { type: a.type } : {}),
                ...(a.name != null ? { name: a.name } : {}),
                ...(a.email != null ? { email: a.email } : {}),
                ...(a.status != null ? { status: a.status } : {})
            };
        }
        return null;
    };

    const attendees = Array.isArray(payload?.attendees)
        ? payload.attendees.map(toAttendee).filter(Boolean)
        : (Array.isArray(payload?.contacts) ? payload.contacts.map(toAttendee).filter(Boolean) : []);

    return {
        title: payload?.title ?? payload?.summary ?? 'Appointment',
        description: payload?.description ?? payload?.summary ?? '',
        participantName: payload?.participantName ?? '',
        ...(localStart ? { startDate: localStart.format('M/D/YYYY'), startTime: localStart.format('h:mm a') } : {}),
        ...(localEnd ? { endTime: localEnd.format('h:mm a') } : {}),
        ...(payload?.status != null ? { status: payload.status } : {}),
        ...(attendees.length ? { attendees } : {})
    };
}

async function listAppointments({ user, authHeader, range }) {
    try {
        const baseUrl = getNetSuiteRestletsBaseUrl({ user });
        if (!baseUrl) {
            return {
                successful: false,
                returnMessage: {
                    messageType: 'warning',
                    message: 'Missing NetSuite account information.',
                    ttl: 5000
                }
            };
        }
        const startDate = range?.startDate ?? moment().subtract(1, 'month').format('YYYY-MM-DD');
        const endDate = range?.endDate ?? moment().add(3, 'month').format('YYYY-MM-DD');

        const url = `${baseUrl}/app/site/hosting/restlet.nl`;
        const pageSize = 1000;
        let page = 0;
        const rows = [];
        const res = await axios.get(url, {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
            params: {
                script: "customscript_rcfetchcalendarevents",
                deploy: "customdeploy_rcfetchcalendarevents", //TODO need to remove this for actual deployment and scriptId 646
                startDate,
                endDate,
                page,
                pageSize
            }
        });
        const body = res?.data ?? {};
        const data = Array.isArray(body?.data) ? body.data : [];
        rows.push(...data);
        const appointments = rows.map(e => normalizeNetSuiteCalendarEventToAppointment({
            calendarEvent: e,
            timezoneOffset: user?.timezoneOffset
        })).filter(a => a?.id != null);
        return { appointments };
    } catch (error) {
        return {
            successful: false,
            returnMessage: {
                messageType: 'warning',
                message: netSuiteErrorDetails(error, "Error listing appointments"),
                ttl: 60000
            }
        };
    }
}

async function createAppointment({ user, authHeader, payload }) {
    console.log({ message: 'createAppointment function called', payload });
    try {
        const attendeeItems = Array.isArray(payload?.attendee?.items)
            ? payload.attendee.items
            : (Array.isArray(payload?.contacts) && payload.contacts.length
                ? payload.contacts.map(c => ({
                    attendee: { id: typeof c === 'object' ? c.id : c }
                }))
                : []);

        // Parse start and end time from payload.startTimeUtc and durationMinutes if provided
        let startDate = '', startTime = '', endTime = '';
        if (payload.startTimeUtc && payload.durationMinutes != null) {
            let start, end;
            const offset = typeof user?.timezoneOffset === 'string' ? user.timezoneOffset : null;
            if (offset && /^[-+]\d{2}:\d{2}$/.test(offset)) {
                start = moment(payload.startTimeUtc).utcOffset(offset);
                end = moment(start).add(Number(payload.durationMinutes), 'minutes');
            } else {
                // Fetch the user's timezone name only when needed (DST-safe).
                let userTimezone = null;
                try {
                    const getTimeZoneUrl = `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_gettimezone&deploy=customdeploy_gettimezone`;
                    const timeZoneResponse = await axios.get(getTimeZoneUrl, {
                        headers: { 'Authorization': authHeader }
                    });
                    userTimezone = timeZoneResponse?.data?.userTimezone || null;
                } catch (e) {
                    console.log({ message: "Error fetching user timezone", error: e });
                }
                if (userTimezone) {
                    start = moment.utc(payload.startTimeUtc).tz(userTimezone);
                    end = moment.utc(payload.startTimeUtc).add(Number(payload.durationMinutes), 'minutes').tz(userTimezone);
                } else {
                    // fallback: treat as utc if timezone could not be fetched
                    start = moment.utc(payload.startTimeUtc);
                    end = moment.utc(payload.startTimeUtc).add(Number(payload.durationMinutes), 'minutes');
                }
            }
            startDate = start.format('YYYY-MM-DD');
            startTime = start.format('HH:mm:ss');
            endTime = end.format('HH:mm:ss');
        } else {
            // fallback to direct values if provided
            startDate = payload.startDate ?? '';
            startTime = payload.startTime ?? '';
            endTime = payload.endTime ?? '';
        }

        const statusIdRaw = payload?.status?.id ?? payload?.status ?? null;
        const statusId = typeof statusIdRaw === 'string' ? statusIdRaw.toUpperCase() : null;

        const body = {
            title: payload.title,
            startDate,
            startTime,
            endTime,
            timedEvent: true,
            message: payload.summary || payload.message || '',
            ...(statusId ? { status: { id: statusId } } : {}),
            ...(attendeeItems.length ? { attendee: { items: attendeeItems } } : {})
        };

        const recordApiBase = `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/calendarEvent`;
        const res = await axios.post(recordApiBase, body, {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
        });

        const location = res?.headers?.location ?? res?.headers?.Location ?? null;
        const createdIdFromLocation = typeof location === 'string' ? location.split('/').filter(Boolean).pop() : null;
        const createdIdFromBodyRaw = res?.data?.id ?? res?.data?.data?.id;
        const createdIdFromBody = createdIdFromBodyRaw != null ? `${createdIdFromBodyRaw}` : null;
        const createdId = createdIdFromLocation ?? createdIdFromBody ?? null;

        if (!createdId) {
            return {
                successful: false,
                returnMessage: {
                    messageType: 'warning',
                    message: 'NetSuite did not return the created appointment ID.',
                    ttl: 60000
                }
            };
        }

        const getRes = await axios.get(`${recordApiBase}/${createdId}`, {
            headers: { 'Authorization': authHeader }
        });
        const event = getRes?.data?.data ?? getRes?.data ?? null;
        const appointment = normalizeNetSuiteCalendarEventToAppointment({
            calendarEvent: event,
            timezoneOffset: user?.timezoneOffset
        });
        return { appointmentId: appointment?.id ?? createdId, appointment };
    } catch (error) {
        console.log({ message: 'error', error, errorBody: error.response?.data, o: error.response?.data?.['o:errorDetails'] });
        return {
            successful: false,
            returnMessage: {
                messageType: 'warning',
                message: netSuiteErrorDetails(error, "Error creating appointment"),
                ttl: 60000
            }
        };
    }
}

async function updateAppointment({ user, authHeader, appointmentId, patchBody }) {
    console.log({ message: 'updateAppointment function called', patchBody, appointmentId });
    const body: any = {};
    try {
        const patch = patchBody ?? {};
        const startUtc = patch.startTime ?? patch.startTimeUtc ?? patch.start_at ?? patch.startDate;
        const hasStartTimeUpdate = startUtc != null;

        if (hasStartTimeUpdate) {
            // Resolve a timezone only when the patch actually includes a start time.
            let timezone = user?.timezoneOffset;
            if (!timezone) {
                try {
                    const getTimeZoneUrl = `https://${user.hostname.split(".")[0]}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=customscript_gettimezone&deploy=customdeploy_gettimezone`;
                    const timeZoneResponse = await axios.get(getTimeZoneUrl, {
                        headers: { 'Authorization': authHeader }
                    });
                    timezone = timeZoneResponse?.data?.userTimezone || 'UTC';
                } catch (err) {
                    timezone = 'UTC'; // fallback
                }
            }

            const durationMinutes = Number(patch.durationMinutes ?? 0);
            const start = moment.utc(startUtc).tz(timezone);
            const end = Number.isFinite(durationMinutes)
                ? moment(start).add(durationMinutes, 'minutes')
                : null;

            body.startDate = start.format('YYYY-MM-DD');
            body.startTime = start.format('HH:mm:ss');
            body.endTime = end ? end.format('HH:mm:ss') : '';
        }

        // Status format for NetSuite
        const statusIdRaw = patch?.status?.id ?? patch?.status;
        if (typeof statusIdRaw === 'string' && statusIdRaw.trim()) {
            body.status = { id: statusIdRaw.trim().toUpperCase() };
        }

        if (Object.prototype.hasOwnProperty.call(patch, 'summary')) {
            body.message = patch.summary ?? '';
        }
        else if (Object.prototype.hasOwnProperty.call(patch, 'message')) {
            body.message = patch.message ?? '';
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
            body.title = patch.title;
        }

        const hasAttendeeUpdate = Array.isArray(patch.contacts);
        if (hasAttendeeUpdate) {
            const attendeeItems = patch.contacts
                .map((contact) => {
                    const id = contact && typeof contact === 'object' ? contact.id : contact;
                    console.log({ message: 'id', id });
                    if (id == null || `${id}`.trim() === '') return null;
                    return { attendee: { id: `${id}` } };
                })
                .filter(Boolean);
            // An explicitly supplied empty contacts array clears attendees.
            body.attendee = { items: attendeeItems };
        }
        console.log({ message: 'body', body });
        const recordUrl = `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/calendarEvent/${appointmentId}`;
        const patchUrl = hasAttendeeUpdate ? `${recordUrl}?replace=attendee` : recordUrl;
        await axios.patch(patchUrl, body, {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
        });

        // NetSuite record PATCH requests return 204 No Content. Reload the record so
        // callers receive the complete updated appointment promised by the contract.
        return refreshAppointment({ user, authHeader, appointmentId });
    } catch (error) {
        console.log({ message: 'error', error, errorBody: error.response?.data });
        // Print errorDetails from the NetSuite error body for easier debugging
        if (error?.response?.data?.['o:errorDetails']) {
            console.log('NetSuite errorDetails:', error.response.data['o:errorDetails']);
        }
        return {
            successful: false,
            returnMessage: {
                messageType: 'warning',
                message: netSuiteErrorDetails(error, "Error updating appointment"),
                ttl: 60000
            }
        };
    }
}

async function refreshAppointment({ user, authHeader, appointmentId }) {
    console.log({ message: 'refreshAppointment function called', appointmentId });
    try {
        const res = await axios.get(`https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/calendarEvent/${appointmentId}`, {
            headers: { 'Authorization': authHeader }
        });
        const event = res?.data?.data ?? res?.data ?? null;

        console.log({ message: 'event', event });
        if (!event) {
            return {
                successful: false,
                returnMessage: {
                    messageType: 'warning',
                    message: 'Appointment not found in NetSuite.',
                    ttl: 5000
                }
            };
        }
        return {
            appointment: normalizeNetSuiteCalendarEventToAppointment({
                calendarEvent: event,
                timezoneOffset: user?.timezoneOffset
            })
        };
    } catch (error) {
        return {
            successful: false,
            returnMessage: {
                messageType: 'warning',
                message: netSuiteErrorDetails(error, "Error refreshing appointment"),
                ttl: 60000
            }
        };
    }
}

async function confirmAppointment({ user, authHeader, appointmentId }) {
    console.log({ message: 'confirmAppointment function called', appointmentId });
    try {
        const recordApiBase = `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/calendarEvent/${appointmentId}`;
        const patchRes = await axios.patch(recordApiBase, { status: { id: 'CONFIRMED' } }, {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
        });

        return {
            successful: true,
            returnMessage: {
                messageType: 'success',
                message: "Appointment confirmed successfully",
                ttl: 60000
            }
        };
    } catch (error) {
        return {
            successful: false,
            returnMessage: {
                messageType: 'warning',
                message: netSuiteErrorDetails(error, "Error confirming appointment"),
                ttl: 60000
            }
        };
    }
}

async function cancelAppointment({ user, authHeader, appointmentId }) {
    try {
        const recordApiBase = `https://${user.hostname.split(".")[0]}.suitetalk.api.netsuite.com/services/rest/record/v1/calendarEvent/${appointmentId}`;
        const patchRes = await axios.patch(recordApiBase, { status: { id: 'CANCELLED' } }, {
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
        });
        return {
            successful: true,
            returnMessage: {
                messageType: 'success',
                message: "Appointment cancelled successfully",
                ttl: 60000
            }
        };
    } catch (error) {
        return {
            successful: false,
            returnMessage: {
                messageType: 'warning',
                message: netSuiteErrorDetails(error, "Error cancelling appointment"),
                ttl: 60000
            }
        };
    }
}
exports.getAuthType = getAuthType;
exports.getOauthInfo = getOauthInfo;
exports.getUserInfo = getUserInfo;
exports.createCallLog = createCallLog;
exports.updateCallLog = updateCallLog;
exports.getCallLog = getCallLog;
exports.createMessageLog = createMessageLog;
exports.updateMessageLog = updateMessageLog;
exports.findContact = findContact;
exports.createContact = createContact;
exports.unAuthorize = unAuthorize;
exports.upsertCallDisposition = upsertCallDisposition;
exports.findContactWithName = findContactWithName;
exports.getLogFormatType = getLogFormatType;
exports.getUserList = getUserList;
exports.listAppointments = listAppointments;
exports.createAppointment = createAppointment;
exports.updateAppointment = updateAppointment;
exports.refreshAppointment = refreshAppointment;
exports.confirmAppointment = confirmAppointment;
exports.cancelAppointment = cancelAppointment;

export {};
