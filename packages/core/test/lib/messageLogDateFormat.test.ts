const moment = require('moment-timezone');
const {
  MESSAGE_LOG_DATE_FORMAT_KEY,
  MESSAGE_LOG_DATE_FORMAT_DEFAULT,
  SUPPORTED_MESSAGE_LOG_DATE_FORMATS,
  parseMessageLogDateFormat,
  resolveMessageLogDateFormat,
  formatMessageLogDate
} = require('../../lib/messageLogDateFormat');

describe('messageLogDateFormat', () => {
  test('exports the setting key, sentinel and the call-log format options', () => {
    expect(MESSAGE_LOG_DATE_FORMAT_KEY).toBe('messageLogDateFormat');
    expect(MESSAGE_LOG_DATE_FORMAT_DEFAULT).toBe('default');
    expect(SUPPORTED_MESSAGE_LOG_DATE_FORMATS).toEqual([
      'YYYY-MM-DD hh:mm:ss A',
      'YYYY-MM-DD HH:mm:ss',
      'MM/DD/YYYY hh:mm:ss A',
      'MM/DD/YYYY HH:mm:ss',
      'DD/MM/YYYY hh:mm:ss A',
      'DD/MM/YYYY HH:mm:ss'
    ]);
    expect(Object.isFrozen(SUPPORTED_MESSAGE_LOG_DATE_FORMATS)).toBe(true);
  });

  const defaultFormat = { dateTime: 'YYYY-MM-DD hh:mm:ss A', date: 'YYYY-MM-DD', time: 'hh:mm:ss A' };

  describe('resolveMessageLogDateFormat', () => {
    test.each([
      ['YYYY-MM-DD hh:mm:ss A', 'YYYY-MM-DD', 'hh:mm:ss A'],
      ['YYYY-MM-DD HH:mm:ss', 'YYYY-MM-DD', 'HH:mm:ss'],
      ['MM/DD/YYYY hh:mm:ss A', 'MM/DD/YYYY', 'hh:mm:ss A'],
      ['MM/DD/YYYY HH:mm:ss', 'MM/DD/YYYY', 'HH:mm:ss'],
      ['DD/MM/YYYY hh:mm:ss A', 'DD/MM/YYYY', 'hh:mm:ss A'],
      ['DD/MM/YYYY HH:mm:ss', 'DD/MM/YYYY', 'HH:mm:ss']
    ])('splits %s at the first space', (value, date, time) => {
      expect(resolveMessageLogDateFormat({ messageLogDateFormat: { value } })).toEqual({
        dateTime: value,
        date,
        time
      });
    });

    test.each([
      ['missing user settings', undefined],
      ['null user settings', null],
      ['a missing setting', {}],
      ['a setting without a value', { messageLogDateFormat: {} }],
      ['an empty value', { messageLogDateFormat: { value: '' } }],
      ['the default sentinel', { messageLogDateFormat: { value: 'default' } }],
      ['an unsupported format', { messageLogDateFormat: { value: 'YYYY' } }],
      ['a differently cased format', { messageLogDateFormat: { value: 'yyyy-mm-dd hh:mm:ss a' } }],
      ['a null value', { messageLogDateFormat: { value: null } }],
      ['a numeric value', { messageLogDateFormat: { value: 20240115 } }],
      ['an object value', { messageLogDateFormat: { value: { format: 'YYYY-MM-DD HH:mm:ss' } } }]
    ])('returns the default format for %s', (_label, userSettings) => {
      expect(resolveMessageLogDateFormat(userSettings)).toEqual(defaultFormat);
    });

    test('ignores the call-log date format setting', () => {
      expect(resolveMessageLogDateFormat({ logDateFormat: { value: 'DD/MM/YYYY HH:mm:ss' } })).toEqual(defaultFormat);
    });

    test('reads the admin-merged value the same way as a user value', () => {
      expect(resolveMessageLogDateFormat({
        messageLogDateFormat: { value: 'MM/DD/YYYY HH:mm:ss', customizable: false }
      })).toEqual({ dateTime: 'MM/DD/YYYY HH:mm:ss', date: 'MM/DD/YYYY', time: 'HH:mm:ss' });
    });
  });

  describe('parseMessageLogDateFormat', () => {
    test('resolves a raw setting value', () => {
      expect(parseMessageLogDateFormat('DD/MM/YYYY HH:mm:ss')).toEqual({
        dateTime: 'DD/MM/YYYY HH:mm:ss',
        date: 'DD/MM/YYYY',
        time: 'HH:mm:ss'
      });
      expect(parseMessageLogDateFormat('default')).toEqual(defaultFormat);
      expect(parseMessageLogDateFormat(undefined)).toEqual(defaultFormat);
    });
  });

  describe('formatMessageLogDate', () => {
    const messageTime = moment('2024-01-15T14:30:45Z').utcOffset(0);
    const configured = { messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss' } };

    test.each([
      ['date', '15/01/2024'],
      ['time', '14:30:45'],
      ['dateTime', '15/01/2024 14:30:45']
    ])('formats the %s part with the configured format', (part, expected) => {
      expect(formatMessageLogDate(messageTime, { userSettings: configured, part, legacyFormat: 'YY/MM/DD' })).toBe(expected);
    });

    test.each([
      ['no setting', {}],
      ['the default sentinel', { messageLogDateFormat: { value: 'default' } }],
      ['an unsupported value', { messageLogDateFormat: { value: 'YYYY' } }]
    ])('uses the default format and ignores legacyFormat for %s', (_label, userSettings) => {
      expect(formatMessageLogDate(messageTime, { userSettings, part: 'date', legacyFormat: 'YY/MM/DD' })).toBe('2024-01-15');
      expect(formatMessageLogDate(messageTime, { userSettings, part: 'time' })).toBe('02:30:45 PM');
    });

    test('keeps the timezone offset the caller applied', () => {
      const shifted = moment('2024-01-15T14:30:45Z').utcOffset('-05:00');
      expect(formatMessageLogDate(shifted, { userSettings: configured, part: 'dateTime', legacyFormat: 'YY/MM/DD' })).toBe('15/01/2024 09:30:45');
    });

    test('accepts a raw date value and formats it in UTC when the caller applies no offset', () => {
      const utcSettings = { messageLogDateFormat: { value: 'YYYY-MM-DD hh:mm:ss A' } };
      expect(formatMessageLogDate(moment.utc('2024-01-15T14:30:45Z'), { userSettings: utcSettings, part: 'dateTime', legacyFormat: 'YY/MM/DD' }))
        .toBe('2024-01-15 02:30:45 PM');
      expect(formatMessageLogDate('2024-01-15T14:30:45Z', { userSettings: utcSettings, part: 'date', legacyFormat: 'YY/MM/DD' }))
        .toBe(moment('2024-01-15T14:30:45Z').format('YYYY-MM-DD'));
    });
  });
});

export {};
