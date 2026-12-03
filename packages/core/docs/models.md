# Models

The package uses Sequelize for durable application data and Dynamoose for selected config and cache workflows.

## Sequelize Models

### `models/sequelize.ts`

Creates the shared Sequelize instance from `AC_DATABASE_URL`, falling back to
`DATABASE_URL` for backward compatibility. When both are set, `AC_DATABASE_URL` wins
and a warning is emitted. Startup logging identifies the selected database target but
omits credentials and URL query parameters. SQLite URLs use the SQLite dialect.
Postgres URLs use the Postgres dialect, with SSL disabled for localhost database hosts
and enabled for other hosts unless `DATABASE_SSL` is set.

### `models/userModel.ts`

Stores CRM-authenticated users.

New tables store `accessToken` and `refreshToken` in `VARCHAR(3500)` columns. PostgreSQL
upgrades widen smaller legacy columns to `TEXT` and preserve columns that already have
enough capacity.

| Field | Notes |
| --- | --- |
| `id` | Primary key; effectively `{crmUserId}-{platform}` |
| `rcAccountId` | RingCentral account id |
| `hostname` | CRM hostname or tenant host |
| `timezoneName` | User timezone name when available |
| `timezoneOffset` | Offset stored as a string |
| `platform` | Connector platform name |
| `accessToken` | OAuth access token or API key, encrypted at rest |
| `refreshToken` | OAuth refresh token, encrypted at rest |
| `tokenExpiry` | Access token expiry |
| `platformAdditionalInfo` | Connector-specific metadata such as `proxyId` or token URL. Bullhorn REST tokens and VinSolutions access tokens are encrypted at rest. |
| `hashedRcExtensionId` | Hashed RingCentral extension id |
| `userSettings` | Per-user settings JSON |

### `models/callLogModel.ts`

Stores the mapping between telephony sessions and CRM call logs.

| Field | Notes |
| --- | --- |
| `id` | Telephony call id |
| `sessionId` | Session id; also part of the composite primary key |
| `extensionNumber` | Legacy RingCentral extension number identity; part of the composite primary key |
| `hashedExtensionId` | Hashed RingCentral extension id used for current call-log identity; part of the composite primary key |
| `platform` | Connector platform |
| `thirdPartyLogId` | CRM log id |
| `userId` | App Connect user id |
| `contactId` | CRM contact id used for the log |

### `models/messageLogModel.ts`

Stores message-log linkage records.

| Field | Notes |
| --- | --- |
| `id` | Message id or conversation log id |
| `platform` | Connector platform |
| `conversationId` | Conversation identifier |
| `conversationLogId` | Shared key used to group related message logs |
| `thirdPartyLogId` | CRM log id |
| `userId` | App Connect user id |

### `models/adminConfigModel.ts`

Stores account-level admin configuration.

| Field | Notes |
| --- | --- |
| `id` | Hashed RingCentral account id |
| `userSettings` | Account-level settings policy |
| `customAdapter` | Obsolete field kept for compatibility |
| `adminAccessToken` | RingCentral admin access token, encrypted at rest |
| `adminRefreshToken` | RingCentral admin refresh token, encrypted at rest |
| `adminTokenExpiry` | Admin token expiry |
| `userMappings` | JSON mapping between CRM users and RingCentral extensions: `{ crmUserId, rcExtensionId: string[], rcxAgentIds?: { [rcExtensionId]: string[] } }`. `rcxAgentIds` holds the RingCX agent IDs of each mapped extension, so a log that names only a RingCX agent (`additionalSubmission.adminAssignedUserRcxAgentId`) can still find its CRM user. `POST /admin/settings` replaces the array, but a mapping that omits an extension's `rcxAgentIds` entry keeps the agent IDs stored for that extension while it stays mapped (older extension and console builds never send them); an explicit `[]` for an extension, or `rcxAgentIds: null` for the whole mapping, clears them |

### `models/cacheModel.ts`

Stores temporary task state, mainly for async plugin work.

| Field | Notes |
| --- | --- |
| `id` | Task id. Async plugin callback tasks use the UUID sent to the plugin as `asyncTaskId`. |
| `status` | Task status such as `pending`, `initialized`, `completed`, or `failed` |
| `userId` | Owning user |
| `cacheKey` | Logical task family. Async plugin tasks use `asyncPluginTask-<pluginId>`. |
| `data` | Optional task payload. Pending async plugin tasks keep callback URL, plugin id, log lookup fields, original input, and analytics context. Terminal tasks keep minimal analytics context/log type and an optional failure `message`. |
| `expiry` | Cleanup cutoff. Async plugin callback tasks expire after one week; completed/failed tasks remain until then to suppress duplicate callbacks. Cleanup records timeout for overdue pending/processing tasks. |

### `models/accountDataModel.ts`

Stores account-scoped cached data.

Composite primary key:

- `rcAccountId`
- `platformName`
- `dataKey`

Main usage in current code:

- cached contact lookups keyed as `contact-${phoneNumber}`
- connector account-level data (for example Pipedrive `activityTypes`, Bullhorn `bullhornData`), keyed by the data key registered in the connector's `accountData` table

Helper exports from `lib/accountData.ts`:

- `getAccountData()` returns cached data unless it is older than the descriptor's `ttlMs` (default 24 hours) or `forceRefresh` is set. It serves stale data when a refresh fails.
- `getAccountDataKeys()` lists the data keys a connector registered.
- See [Account-level data](../../../docs/developers/account-level-data.md) for the connector-facing guide.
- Account-data descriptors can set `mergePartialResult: true` when individual object properties are fetched independently. Successful properties then replace cached values, while omitted failed properties retain their last known good values.

### `models/callDownListModel.ts`

Stores user-owned call-down queue items.

| Field | Notes |
| --- | --- |
| `id` | Primary key |
| `userId` | Owning user |
| `contactId` | CRM contact id |
| `contactType` | Contact entity type |
| `status` | Queue state such as `scheduled` or `called` |
| `scheduledAt` | Requested follow-up time |
| `lastCallAt` | Last call timestamp |

This model enables timestamps and indexes on `userId`, `status`, `scheduledAt`, and `userId + status`.

### `models/llmSessionModel.ts`

Stores a lightweight mapping from an LLM session id to a JWT token.

## Dynamoose Models

### `models/dynamo/connectorSchema.ts`

Stores connector metadata used by proxy integrations.

Important role:

- source of truth for `Connector.getProxyConfig(proxyId)`

This schema is a dependency of auth, contact, log, admin, and proxy connector flows.

### `models/dynamo/lockSchema.ts`

Stores distributed lock state used by token refresh and similar coordination logic.

### `models/dynamo/noteCacheSchema.ts`

Stores note cache entries keyed by `sessionId`.

Main usage:

- `handlers/log.ts` can read cached notes during server-side call logging
- `saveNoteCache()` writes entries with a TTL
