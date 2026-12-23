export type SharedSMSLogFormat = 'text/plain' | 'text/html' | 'text/markdown' | (string & {});

export interface SharedSMSNamedParty {
  name?: string;
  [key: string]: unknown;
}

export interface SharedSMSEntity {
  recordType?: string;
  creationTime?: any;
  direction?: string;
  author?: SharedSMSNamedParty;
  from?: SharedSMSNamedParty | null;
  initiator?: SharedSMSNamedParty;
  assignee?: SharedSMSNamedParty;
  text?: string;
  subject?: string;
  body?: string;
  [key: string]: unknown;
}

export interface SharedSMSMessage {
  lastModifiedTime?: any;
  [key: string]: unknown;
}

export interface SharedSMSOwner {
  name?: string;
  extensionType?: string;
  extensionId?: string | number;
  [key: string]: unknown;
}

export interface SharedSMSConversation {
  creationTime?: any;
  messages: SharedSMSMessage[];
  entities?: SharedSMSEntity[];
  owner?: SharedSMSOwner;
  [key: string]: unknown;
}

export interface ComposeSharedSMSLogParams {
  logFormat?: SharedSMSLogFormat;
  conversation: SharedSMSConversation;
  contactName: string;
  timezoneOffset?: string | number;
  customSubject?: string | null;
  /** Selected-message logs append the first message's date and time. Shared SMS keeps the undated subject other connectors already expect. */
  includeTime?: boolean;
  /** Shared SMS stays newest-first. Selected-message logs opt into oldest-first. */
  entryOrder?: 'newestFirst' | 'oldestFirst';
  /**
   * The user's `messageLogDateFormat` setting value. Missing, `default` or
   * unsupported values use `YYYY-MM-DD hh:mm:ss A`.
   */
  messageLogDateFormat?: string | null;
}

/** moment.js formats the composer uses for each dated position. */
export interface SharedSMSDateFormats {
  /** Subject suffix when `includeTime` is set. */
  subjectDateTime: string;
  /** Date part of the Started and Ended summary lines. */
  summaryDate: string;
  /** Time part of the Started and Ended summary lines. */
  summaryTime: string;
  /** Timestamp of each message, note and assignment entry. */
  entryDateTime: string;
}

export interface SharedSMSLogContent {
  subject: string;
  body: string;
}

export interface SharedSMSOwnerInfo {
  type: 'callQueue' | 'user';
  name: string;
  extensionId?: string | number;
}

export interface SharedSMSEntityCounts {
  messageCount: number;
  noteCount: number;
}

export interface SharedSMSProcessedEntry {
  type: string;
  creationTime: any;
  content: string;
}

export interface ComposeSharedSMSBodyParams extends ComposeSharedSMSLogParams {
  conversationCreatedDate: any;
  conversationUpdatedDate: any;
  logFormat: SharedSMSLogFormat;
}

export interface ProcessSharedSMSEntitiesParams {
  entities: SharedSMSEntity[];
  timezoneOffset?: string | number;
  logFormat: SharedSMSLogFormat;
  contactName: string;
  entryOrder?: 'newestFirst' | 'oldestFirst';
  /** See ComposeSharedSMSLogParams.messageLogDateFormat. */
  messageLogDateFormat?: string | null;
}

export interface ProcessSharedSMSEntityParams extends Omit<ProcessSharedSMSEntitiesParams, 'entities'> {
  entity: SharedSMSEntity;
}

export interface FormatSharedSMSEntryParams {
  entity: SharedSMSEntity;
  formattedTime: string;
  creationTime: any;
  logFormat: SharedSMSLogFormat;
  contactName?: string;
}

export interface ComposeSharedSMSFormattedBodyParams {
  conversationCreatedDate: any;
  conversationUpdatedDate: any;
  contactName: string;
  agents: string[];
  ownerInfo: SharedSMSOwnerInfo | null;
  messageCount: number;
  noteCount: number;
  formattedEntries: SharedSMSProcessedEntry[];
  /** Defaults to the `YYYY-MM-DD hh:mm:ss A` formats. */
  dateFormats?: SharedSMSDateFormats;
}
