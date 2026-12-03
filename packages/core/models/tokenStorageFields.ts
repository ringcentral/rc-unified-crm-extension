import { decryptStoredCredential, encryptStoredCredential, isEncryptedCredential } from '../lib/tokenEncryption';

export const USER_TOKEN_STORAGE_LENGTH = 3500;
export const VINSOLUTIONS_CONNECTED = 'vinsolutions-connected';
export const VINSOLUTIONS_SUPPORT_TOKEN_CACHE_PREFIX = 'support-vinsolutions-';
export const VINSOLUTIONS_SUPPORT_TOKEN_SCOPE = 'cache.data.accessToken';

const tokenFields = {
    users: {
        accessToken: null,
        refreshToken: null,
        platformAdditionalInfo: ['bhRestToken', 'vinsLeadManagementAccessToken', 'vinsCallTrackingAccessToken'],
    },
    adminConfigs: {
        adminAccessToken: null,
        adminRefreshToken: null,
    },
    cache: {
        data: ['accessToken'],
    },
};

type TokenTable = keyof typeof tokenFields;
type TokenTransform = (value: string, scope: string) => string;

function transformTokenField(table: TokenTable, field: string, value: unknown, transform: TokenTransform, platform?: unknown): unknown {
    const scope = `${table}.${field}`;
    const jsonFields: string[] | null = tokenFields[table][field];
    if (!jsonFields) {
        if (typeof value !== 'string' || value === '' ||
            (scope === 'users.accessToken' && platform === 'vinsolutions' && value === VINSOLUTIONS_CONNECTED)) {
            return value;
        }
        return transform(value, scope);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return value;
    }

    const fields = value as Record<string, unknown>;
    let result = fields;
    for (const key of jsonFields) {
        const credential = fields[key];
        if (typeof credential !== 'string' || credential === '') {
            continue;
        }
        const transformed = transform(credential, `${scope}.${key}`);
        if (transformed !== credential) {
            if (result === fields) {
                result = { ...fields };
            }
            result[key] = transformed;
        }
    }
    return result;
}

export function tokenFieldAccessors<T extends TokenTable>(table: T, field: Extract<keyof typeof tokenFields[T], string>) {
    return {
        get(this: { getDataValue(field: string): unknown }) {
            return transformTokenField(table, field, this.getDataValue(field), decryptStoredCredential);
        },
        set(this: { getDataValue(field: string): unknown; setDataValue(field: string, value: unknown): void }, value: unknown) {
            const platform = table === 'users' ? this.getDataValue('platform') : undefined;
            this.setDataValue(field, transformTokenField(table, field, value, encryptStoredCredential, platform));
        },
    };
}

export function encryptLegacyTokenRow(table: TokenTable, row: Record<string, unknown>): Record<string, unknown> {
    const updates: Record<string, unknown> = {};
    for (const field of Object.keys(tokenFields[table])) {
        const original = row[field];
        const encrypted = transformTokenField(table, field, original, (value, scope) => {
            if (isEncryptedCredential(value)) {
                decryptStoredCredential(value, scope);
                return value;
            }
            return encryptStoredCredential(value, scope);
        }, row.platform);
        if (encrypted !== original) {
            updates[field] = encrypted;
        }
    }
    return updates;
}
