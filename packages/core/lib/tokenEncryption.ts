import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const PREFIX = 'ac-token:';
const VERSION = 'v1';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

// Returns null when OAUTH_TOKEN_ENCRYPTION_KEY is not configured, which disables
// encryption (credentials are stored as plaintext). A configured but malformed
// key still throws so a typo never silently downgrades to plaintext.
function readEncryptionKey(): Buffer | null {
  const configuredKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
  if (!configuredKey) {
    return null;
  }

  const key = Buffer.from(configuredKey, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== configuredKey) {
    throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY must be 32 bytes encoded as standard Base64');
  }
  return key;
}

function getKeyId(key: Buffer): string {
  return createHash('sha256').update(key).digest().subarray(0, 12).toString('base64url');
}

function getAuthenticatedData(keyId: string, scope: string): Buffer {
  return Buffer.from(`${PREFIX}${VERSION}:${keyId}:${scope}`, 'utf8');
}

function decodePart(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.toString('base64url') !== encoded) {
    throw new Error('Malformed encrypted OAuth credential');
  }
  return bytes;
}

export function assertTokenEncryptionKeyConfigured(): void {
  readEncryptionKey();
}

// Migration entry points must not run without a key: encryption would silently
// no-op and report success with zero updated rows.
export function requireTokenEncryptionKey(): void {
  if (!readEncryptionKey()) {
    throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY is not configured');
  }
}

export function isTokenEncryptionEnabled(): boolean {
  return readEncryptionKey() !== null;
}

export function isEncryptedCredential(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function encryptStoredCredential(value: string, scope: string): string {
  if (value === '') {
    return value;
  }

  const key = readEncryptionKey();
  if (!key) {
    return value;
  }
  const keyId = getKeyId(key);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(getAuthenticatedData(keyId, scope));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${PREFIX}${VERSION}:${keyId}:${nonce.toString('base64url')}:${ciphertext.toString('base64url')}:${tag.toString('base64url')}`;
}

export function decryptStoredCredential(value: string, scope: string): string {
  if (!isEncryptedCredential(value)) {
    return value;
  }

  const [version, keyId, encodedNonce, encodedCiphertext, encodedTag, ...rest] = value.slice(PREFIX.length).split(':');
  if (version !== VERSION || !keyId || !encodedNonce || !encodedCiphertext || !encodedTag || rest.length) {
    throw new Error('Malformed or unsupported encrypted OAuth credential');
  }
  const nonce = decodePart(encodedNonce);
  const ciphertext = decodePart(encodedCiphertext);
  const tag = decodePart(encodedTag);
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Malformed encrypted OAuth credential');
  }

  const key = readEncryptionKey();
  if (!key) {
    throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY is not configured but the stored credential is encrypted');
  }
  if (keyId !== getKeyId(key)) {
    throw new Error('OAuth token encryption key does not match stored credential');
  }

  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(getAuthenticatedData(keyId, scope));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Stored OAuth credential failed authentication');
  }
}
