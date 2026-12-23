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
// before the client offers it: unknown values fall back to the first option.
const SUPPORTED_MESSAGE_LOG_DATE_FORMATS: readonly SupportedMessageLogDateFormat[] = Object.freeze([
    'YYYY-MM-DD hh:mm:ss A',
    'YYYY-MM-DD HH:mm:ss',
    'MM/DD/YYYY hh:mm:ss A',
    'MM/DD/YYYY HH:mm:ss',
    'DD/MM/YYYY hh:mm:ss A',
    'DD/MM/YYYY HH:mm:ss'
]);

/**
 * Splits a message-log date format at its first space. A missing, `default`
 * (stored by earlier clients) or unsupported value resolves to
 * `YYYY-MM-DD hh:mm:ss A`, the same default as the call-log setting.
 */
function parseMessageLogDateFormat(value: unknown): ResolvedMessageLogDateFormat {
    const format = SUPPORTED_MESSAGE_LOG_DATE_FORMATS.find(supported => supported === value)
        ?? SUPPORTED_MESSAGE_LOG_DATE_FORMATS[0];
    const separatorIndex = format.indexOf(' ');
    return {
        dateTime: format,
        date: format.slice(0, separatorIndex),
        time: format.slice(separatorIndex + 1)
    };
}

/** Reads `userSettings.messageLogDateFormat.value` and resolves it like parseMessageLogDateFormat. */
function resolveMessageLogDateFormat(userSettings?: UserSettings | null): ResolvedMessageLogDateFormat {
    return parseMessageLogDateFormat(userSettings?.[MESSAGE_LOG_DATE_FORMAT_KEY]?.value);
}

/**
 * Formats a message-log date with the user's effective format. Only the format
 * string changes: pass a moment that already carries the caller's timezone
 * offset. `legacyFormat` is still accepted from older connectors but unused.
 */
function formatMessageLogDate(momentValue: any, { userSettings, part }: FormatMessageLogDateOptions): string {
    const momentTime = moment.isMoment(momentValue) ? momentValue : moment(momentValue);
    return momentTime.format(resolveMessageLogDateFormat(userSettings)[part]);
}

export {
    MESSAGE_LOG_DATE_FORMAT_KEY,
    MESSAGE_LOG_DATE_FORMAT_DEFAULT,
    SUPPORTED_MESSAGE_LOG_DATE_FORMATS,
    parseMessageLogDateFormat,
    resolveMessageLogDateFormat,
    formatMessageLogDate
};
