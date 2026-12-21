import {
  assertTokenEncryptionKeyConfigured,
  requireTokenEncryptionKey,
  decryptStoredCredential,
  encryptStoredCredential,
  isEncryptedCredential
} from '../../lib/tokenEncryption';

describe('stored OAuth credential encryption', () => {
  const originalKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
  const scope = 'users.refreshToken';

  beforeEach(() => {
    process.env.OAUTH_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  });

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
    } else {
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY = originalKey;
    }
  });

  it('encrypts repeated values with distinct nonces and recovers the original string', () => {
    const original = 'sample-provider-token-令牌🔑';
    const first = encryptStoredCredential(original, scope);
    const second = encryptStoredCredential(original, scope);

    expect(isEncryptedCredential(first)).toBe(true);
    expect(first).not.toContain(original);
    expect(first).not.toBe(second);
    expect(decryptStoredCredential(first, scope)).toBe(original);
    expect(decryptStoredCredential(second, scope)).toBe(original);
  });

  it('preserves legacy plaintext and empty values for existing records', () => {
    expect(isEncryptedCredential('legacy-credential')).toBe(false);
    expect(decryptStoredCredential('legacy-credential', scope)).toBe('legacy-credential');
    expect(decryptStoredCredential('', scope)).toBe('');
    expect(encryptStoredCredential('', scope)).toBe('');
  });

  it('authenticates the credential scope and detects changed ciphertext', () => {
    const stored = encryptStoredCredential('sample-provider-token', scope);
    const parts = stored.split(':');
    const ciphertext = Buffer.from(parts[4], 'base64url');
    ciphertext[0] ^= 1;
    parts[4] = ciphertext.toString('base64url');

    expect(() => decryptStoredCredential(stored, 'users.accessToken')).toThrow('failed authentication');
    expect(() => decryptStoredCredential(parts.join(':'), scope)).toThrow('failed authentication');
  });

  it('recognizes reserved prefixes and rejects malformed or unsupported credentials', () => {
    const stored = encryptStoredCredential('sample-provider-token', scope);
    const unknownVersion = stored.replace('ac-token:v1:', 'ac-token:v2:');

    expect(isEncryptedCredential('ac-token:malformed')).toBe(true);
    expect(() => decryptStoredCredential('ac-token:malformed', scope)).toThrow('Malformed or unsupported');
    expect(() => decryptStoredCredential(unknownVersion, scope)).toThrow('Malformed or unsupported');
  });

  it('rejects an encryption key that does not match the stored credential', () => {
    const stored = encryptStoredCredential('sample-provider-token', scope);
    process.env.OAUTH_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');

    expect(() => decryptStoredCredential(stored, scope)).toThrow('does not match');
  });

  it('stores credentials as plaintext when no key is configured', () => {
    delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
    expect(() => assertTokenEncryptionKeyConfigured()).not.toThrow();
    expect(encryptStoredCredential('sample-provider-token', scope)).toBe('sample-provider-token');
    expect(decryptStoredCredential('sample-provider-token', scope)).toBe('sample-provider-token');
  });

  it('requires a key for migrations', () => {
    delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
    expect(() => requireTokenEncryptionKey()).toThrow('is not configured');
  });

  it('cannot read an encrypted credential when no key is configured', () => {
    const stored = encryptStoredCredential('sample-provider-token', scope);
    delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
    expect(() => decryptStoredCredential(stored, scope)).toThrow('is not configured');
  });

  it('rejects invalid keys before writing credentials', () => {

    process.env.OAUTH_TOKEN_ENCRYPTION_KEY = `${Buffer.alloc(32, 7).toString('base64')} `;
    expect(() => assertTokenEncryptionKeyConfigured()).toThrow('must be 32 bytes');

    process.env.OAUTH_TOKEN_ENCRYPTION_KEY = Buffer.alloc(16, 7).toString('base64');
    expect(() => encryptStoredCredential('sample-provider-token', scope)).toThrow('must be 32 bytes');
  });
});
