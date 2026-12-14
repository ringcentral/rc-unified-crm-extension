import type { LogDetailsFormatType } from '../types';

const LOG_DETAILS_FORMAT_TYPE = {
    PLAIN_TEXT: 'text/plain',
    HTML: 'text/html',
    MARKDOWN: 'text/markdown'
} as const satisfies Record<string, LogDetailsFormatType>;

// Machine-readable reasons a client can act on, carried as `errorCode` on a failing response.
//
// SESSION_REVOKED accompanies a 401 and means the stored CRM OAuth token could not be refreshed.
// SESSION_INVALID rides on an in-band 200 failure and means the credential is missing or the CRM
// rejected it. Both mean reconnecting the CRM is the only fix, so a client should prompt for that
// rather than retry. Adding the code never changes a status code, so existing clients that ignore
// it keep their current behavior.
const CRM_ERROR_CODE = {
    SESSION_REVOKED: 'CRM_SESSION_REVOKED',
    SESSION_INVALID: 'CRM_SESSION_INVALID'
} as const;

// App Connect JWT lifetime and refresh timing. A token lives 4 weeks and is rotated (returned in
// `x-refreshed-jwt-token`) on any request made once it is at least 1 week old, so a caller such as
// server-side logging can be idle for up to 3 weeks before its stored token expires.
const JWT_LIFETIME_SECONDS = 28 * 24 * 60 * 60; // 4 weeks
const JWT_REFRESH_AFTER_SECONDS = 7 * 24 * 60 * 60; // 1 week

export {
    CRM_ERROR_CODE,
    JWT_LIFETIME_SECONDS,
    JWT_REFRESH_AFTER_SECONDS,
    LOG_DETAILS_FORMAT_TYPE
};
