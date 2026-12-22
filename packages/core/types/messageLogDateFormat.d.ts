import type { UserSettings } from './common';

/** Sentinel the client stores when the user keeps each connector's existing message-log formats. */
export type MessageLogDateFormatDefault = 'default';

/** The same moment.js formats offered by the call-log `logDateFormat` setting. */
export type SupportedMessageLogDateFormat =
  | 'YYYY-MM-DD hh:mm:ss A'
  | 'YYYY-MM-DD HH:mm:ss'
  | 'MM/DD/YYYY hh:mm:ss A'
  | 'MM/DD/YYYY HH:mm:ss'
  | 'DD/MM/YYYY hh:mm:ss A'
  | 'DD/MM/YYYY HH:mm:ss';

export type MessageLogDateFormatValue = MessageLogDateFormatDefault | SupportedMessageLogDateFormat;

/** Which part of the configured format a log position needs. */
export type MessageLogDateFormatPart = 'date' | 'time' | 'dateTime';

/** A supported format split at its first space into date and time parts. */
export interface ResolvedMessageLogDateFormat {
  dateTime: SupportedMessageLogDateFormat;
  date: string;
  time: string;
}

export interface FormatMessageLogDateOptions {
  /** The user's settings. The helper reads `userSettings.messageLogDateFormat.value`. */
  userSettings?: UserSettings | null;
  part: MessageLogDateFormatPart;
  /** The connector's existing format, used when the setting is missing, `default` or unsupported. */
  legacyFormat: string;
}
