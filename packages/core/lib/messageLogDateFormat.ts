import type {
    FormatMessageLogDateOptions,
    ResolvedMessageLogDateFormat,
    SupportedMessageLogDateFormat,
    UserSettings
} from '../types';

const moment = require('moment-timezone');

const MESSAGE_LOG_DATE_FORMAT_KEY = 'messageLogDateFormat';
const MESSAGE_LOG_DATE_FORMAT_DEFAULT = 'default';

// Same options as the call-log `logDateFormat` setting. Add a new option here
// before the client offers it: unknown values fall back to the legacy formats.
const SUPPORTED_MESSAGE_LOG_DATE_FORMATS: readonly SupportedMessageLogDateFormat[] = Object.freeze([
    'YYYY-MM-DD hh:mm:ss A',
    'YYYY-MM-DD HH:mm:ss',
    'MM/DD/YYYY hh:mm:ss A',
    'MM/DD/YYYY HH:mm:ss',
    'DD/MM/YYYY hh:mm:ss A',
    'DD/MM/YYYY HH:mm:ss'
]);

/**
 * Splits a supported message-log date format at its first space.
 * Returns null for a missing, `default` or unsupported value, which means
 * "keep the caller's legacy format".
 */
function parseMessageLogDateFormat(value: unknown): ResolvedMessageLogDateFormat | null {
    if (typeof value !== 'string' || !SUPPORTED_MESSAGE_LOG_DATE_FORMATS.includes(value as SupportedMessageLogDateFormat)) {
        return null;
    }
    const separatorIndex = value.indexOf(' ');
    return {
        dateTime: value as SupportedMessageLogDateFormat,
        date: value.slice(0, separatorIndex),
        time: value.slice(separatorIndex + 1)
    };
}

/** Reads `userSettings.messageLogDateFormat.value` and resolves it like parseMessageLogDateFormat. */
function resolveMessageLogDateFormat(userSettings?: UserSettings | null): ResolvedMessageLogDateFormat | null {
    return parseMessageLogDateFormat(userSettings?.[MESSAGE_LOG_DATE_FORMAT_KEY]?.value);
}

/**
 * Formats a message-log date with the user's configured format, or with
 * `legacyFormat` when none applies. Only the format string changes: pass a
 * moment that already carries the caller's timezone offset.
 */
function formatMessageLogDate(momentValue: any, { userSettings, part, legacyFormat }: FormatMessageLogDateOptions): string {
    const resolvedFormat = resolveMessageLogDateFormat(userSettings);
    const momentTime = moment.isMoment(momentValue) ? momentValue : moment(momentValue);
    return momentTime.format(resolvedFormat ? resolvedFormat[part] : legacyFormat);
}

export {
    MESSAGE_LOG_DATE_FORMAT_KEY,
    MESSAGE_LOG_DATE_FORMAT_DEFAULT,
    SUPPORTED_MESSAGE_LOG_DATE_FORMATS,
    parseMessageLogDateFormat,
    resolveMessageLogDateFormat,
    formatMessageLogDate
};
