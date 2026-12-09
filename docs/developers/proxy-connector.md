# Proxy Connector

Proxy mode lets you build a connector from JSON configuration instead of a custom Node.js connector server. App Connect stores a `proxyConfig`, renders HTTP requests from that config, sends requests to your API, and maps responses back into the normal connector interface shapes.

Use proxy mode when your CRM or integration platform has predictable REST APIs and does not require complex connector-side logic.

## When To Use Proxy Mode

Proxy mode fits when:

- the CRM has documented REST endpoints
- each App Connect operation maps to one HTTP request
- response data can be mapped with dot paths
- you do not need custom database work or multi-step orchestration
- you are comfortable storing user credentials in App Connect's managed backend

Use a code connector when logging one call requires several dependent API calls, custom retry behavior, connector-specific token refresh logic, or complex side effects.

## Runtime Flow

1. The user selects a proxy connector profile from the Developer Console.
2. Auth data is saved with the App Connect user record, including `platformAdditionalInfo.proxyId`.
3. Core loads `proxyConfig` from the connector store by `proxyId`.
4. The proxy connector implements the same interfaces as a code connector.
5. For each operation, `proxy/engine.ts` renders URL, headers, query, and body values, performs the request with axios, and maps the response.

## Top-Level Config

```json
{
  "meta": {
    "name": "myProxyCrm",
    "displayName": "My Proxy CRM",
    "logFormat": "text/plain"
  },
  "auth": {},
  "requestDefaults": {},
  "operations": {}
}
```

| Field | Description |
| --- | --- |
| `meta` | Connector metadata. `meta.logFormat` controls core log composition. |
| `auth` | Default outbound auth header behavior. |
| `requestDefaults` | Base URL, timeout, and default headers. |
| `operations` | Operation definitions keyed by interface name. |

## Auth

```json
{
  "auth": {
    "type": "apiKey",
    "scheme": "Basic",
    "headerName": "Authorization",
    "credentialTemplate": "{{apiKey}}:",
    "encode": "base64"
  }
}
```
| Field | Description |
| --- | --- |
| `type` | `apiKey` or `oauth`. Defaults to `apiKey` when config is missing. |
| `scheme` | Prefix added before the credential, such as `Basic` or `Bearer`. |
| `headerName` | Header to set. Defaults to `Authorization`. |
| `credentialTemplate` | Template used to build the credential. |
| `encode` | `base64` by default. Use `none` to send the credential as rendered. |
| `tokenEndpointAuthMethod` | OAuth token endpoint client authentication. Defaults to `client_secret_basic`; use `client_secret_post` for providers such as ServiceNow that require client credentials in the form body. |

If `credentialTemplate` is omitted, the proxy connector uses the `authHeader` prepared by core. For OAuth with no template, it can build `Bearer {{user.accessToken}}`.

OAuth `authUrl` is resolved by the client and `tokenUrl` is resolved by the server. Both may include a `{hostname}` placeholder for tenant-specific endpoints.

Operations can override auth with their own `auth` object.

## Request Defaults

```json
{
  "requestDefaults": {
    "baseUrl": "https://api.example.com/v1",
    "timeoutSeconds": 30,
    "defaultHeaders": {
      "Accept": "application/json",
      "X-Connector-Secret": "{{secretKey}}"
    }
  }
}
```

`url` values under operations are joined with `baseUrl` unless they are already absolute HTTP URLs.

## Operation Shape

```json
{
  "operations": {
    "findContact": {
      "method": "GET",
      "url": "/contacts",
      "headers": {},
      "query": {},
      "responseMapping": {}
    }
  }
}
```

| Field | Description |
| --- | --- |
| `method` | HTTP method. Defaults to `GET`. |
| `url` | Absolute URL or path joined to `requestDefaults.baseUrl`. |
| `headers` | Operation-specific headers. |
| `query` | Query parameters. |
| `body` | JSON request body. `GET` and `HEAD` operations send no body unless `body` is configured; other methods send `{}` when it is omitted. |
| `auth` | Optional per-operation auth override. |
| `responseMapping` | Dot-path mapping from response JSON to App Connect data. |

## Templates

Templates use `{{path.to.value}}`. If a string is exactly one template expression, the raw value is inserted. Otherwise the value is converted to a string.

Example:

```json
{
  "query": {
    "phone": "{{phoneNumber}}",
    "includeClosed": "{{additionalSubmission.includeClosed}}"
  }
}
```

Common variables:

| Variable | Description |
| --- | --- |
| `apiKey` | Submitted/stored API key. |
| `authHeader` | Header prepared by core. |
| `secretKey` | Connector secret decoded from Developer Console storage. |
| `user.id` | App Connect user ID without the platform suffix where proxy context builds it. |
| `user.hostname` | Stored CRM hostname. |
| `user.accessToken`, `user.refreshToken`, `user.tokenExpiry` | Stored CRM credentials. |
| `user.platformAdditionalInfo.*` | Values saved from `getUserInfo` mapping. |
| `additionalInfo.*` | API-key auth page fields during `getUserInfo`. |
| `proxyConfig` | Not directly injected; config values should be referenced through templates you define. |

## Operation Variables

| Operation | Important variables |
| --- | --- |
| `getUserInfo` | `apiKey`, `hostname`, `platform`, `userEmail`, `additionalInfo.*` |
| `findContact` | `phoneNumber`, `parsedPhoneNumber.*`, `overridingFormat`, `isExtension` |
| `createContact` | `phoneNumber`, `newContactName`, `newContactType`, `additionalSubmission.*` |
| `findContactWithName` | `name` |
| `createCallLog` | `contactInfo.*`, `callLog.*`, `subject`, `startTime`, `endTime`, `note`, `additionalSubmission.*`, `aiNote`, `transcript`, `voicemailLink`, `voicemailMessageId`, `composedLogDetails`, `hashedAccountId`, `isFromSSCL`, ACE/RingSense fields |
| `getCallLog` | `thirdPartyLogId`, `contactId` |
| `updateCallLog` | `thirdPartyLogId`, `existingCallLog`, `recordingLink`, `recordingDownloadLink`, `voicemailLink`, `voicemailMessageId`, `subject`, `note`, `startTime`, `endTime`, `duration`, `result`, `legs`, `additionalSubmission.*`, `composedLogDetails`, `existingCallLogDetails`, ACE/RingSense fields |
| `upsertCallDisposition` | `thirdPartyLogId`, `existingCallLog`, `dispositions.*` |
| `createMessageLog` | `contactInfo.*`, `message.*`, `creationTime`, `additionalSubmission.*`, `recordingLink`, `faxDocLink`, `faxDownloadLink`, `imageLink`, `videoLink` |
| `updateMessageLog` | `thirdPartyLogId`, `existingMessageLog`, `message.*`, `creationTime`, `additionalSubmission.*`, `imageLink`, `videoLink` |
| `createCallback` | `callback.*`, `callbackId`, `contactId`, `contactType`, `phoneNumber`, `status`, `scheduledAt`, `lastCallAt` |
| `updateCallback`, `markCalledCallback` | `thirdPartyId`, `callback.*`, `previous.*`, plus the same top-level call-back variables as `createCallback` |
| `deleteCallback` | `thirdPartyId`, `callback.*`, plus the same top-level call-back variables as `createCallback` |
| `getUserList` | `user.*` |
| `getLicenseStatus` | `userId`, `platform`, `user.*` |
| `unAuthorize` | `user.*` |

## Response Mappings

Response paths are dot paths against `{ body: response.data }`.

### getUserInfo

```json
{
  "responseMapping": {
    "idPath": "body.user.id",
    "namePath": "body.user.name",
    "timezoneNamePath": "body.user.timezone",
    "overridingApiKeyPath": "body.session.token",
    "messagePath": "body.message",
    "platformAdditionalInfoPaths": {
      "tenantId": "body.user.tenant_id"
    }
  }
}
```

Proxy mode saves `platformAdditionalInfo` after removing any `password` field from submitted auth data.

### findContact And findContactWithName

```json
{
  "responseMapping": {
    "listPath": "body.contacts",
    "item": {
      "idPath": "id",
      "namePath": "name",
      "phonePath": "phone",
      "typePath": "type",
      "titlePath": "title",
      "companyPath": "company",
      "createdDatePath": "created_at",
      "mostRecentActivityDatePath": "updated_at",
      "additionalInfoPath": "additionalInfo"
    }
  }
}
```

`createdDatePath` should map to the CRM record creation timestamp. Auto logging needs it when users choose the "earliest created contact" resolver for multiple contact matches.

Prefer ISO 8601 values with a timezone, such as `2024-01-01T00:00:00Z`. The client also accepts Unix timestamps in seconds, milliseconds, microseconds, or nanoseconds; numeric timestamp strings; `YYYY-MM-DD HH:mm:ss`; date-only `YYYY-MM-DD`; compact `YYYYMMDD` or `YYYYMMDDHHmmss`; RFC-style named dates; and `.NET /Date(1704067200000)/` values. Ambiguous slash formats such as `01/02/2024` are intentionally rejected.

### createContact

```json
{
  "responseMapping": {
    "idPath": "body.id",
    "namePath": "body.name",
    "typePath": "body.type"
  }
}
```

### createCallLog And createMessageLog

```json
{
  "responseMapping": {
    "idPath": "body.activity.id"
  }
}
```

### createCallback

```json
{
  "responseMapping": {
    "idPath": "body.task.id"
  }
}
```

`idPath` defaults to `body.id`. App Connect stores the returned ID as `thirdPartyId` and passes it to `updateCallback`, `markCalledCallback`, and `deleteCallback`. These three operations have no response mapping.

### getCallLog

```json
{
  "responseMapping": {
    "subjectPath": "body.activity.subject",
    "notePath": "body.activity.note",
    "fullBodyPath": "body.activity.description"
  }
}
```

### getUserList

```json
{
  "responseMapping": {
    "listPath": "body.users",
    "idPath": "id",
    "namePath": "name",
    "emailPath": "email"
  }
}
```

### getLicenseStatus

```json
{
  "responseMapping": {
    "isLicenseValidPath": "body.isLicenseValid",
    "licenseStatusPath": "body.licenseStatus",
    "licenseStatusDescriptionPath": "body.licenseStatusDescription"
  }
}
```

## Call-Back Operations

When a user schedules, edits, completes, or removes a call-back, App Connect can sync the change to your CRM. All four operations are optional. A call-back operation that is not configured is skipped without a warning, and the call-back stays in App Connect only.

```json
{
  "operations": {
    "createCallback": {
      "method": "POST",
      "url": "/tasks",
      "body": {
        "contact_id": "{{contactId}}",
        "phone": "{{phoneNumber}}",
        "due_at": "{{scheduledAt}}",
        "status": "Pending"
      },
      "responseMapping": { "idPath": "body.task.id" }
    },
    "updateCallback": {
      "method": "PATCH",
      "url": "/tasks/{{thirdPartyId}}",
      "body": { "due_at": "{{scheduledAt}}" }
    },
    "markCalledCallback": {
      "method": "POST",
      "url": "/tasks/{{thirdPartyId}}/complete"
    },
    "deleteCallback": {
      "method": "DELETE",
      "url": "/tasks/{{thirdPartyId}}"
    }
  }
}
```

- `scheduledAt` is an ISO-8601 UTC timestamp such as `2026-12-14T15:00:00.000Z`.
- `phoneNumber` is sent only when the client includes it while scheduling, and it is not stored. It is not available in update, mark-called, or delete requests.
- The contact name and note are not sent to the connector.
- If the create request fails, App Connect still saves the call-back with an empty `thirdPartyId` and shows a warning. Later update, mark-called, and delete operations are then skipped because there is no CRM record to change.
- Requests use the connected user's credentials, so the CRM sees the call-back as coming from that user.

See [createCallback](interfaces/createCallback.md) for the full call-back contract.

## Troubleshooting Failed Upstream Calls

When your API returns an error, App Connect logs `PROXY_CONNECTOR_REQUEST_FAILED` with the operation, `proxyId`, target host, status code and duration. Response bodies are not logged.

For `401` and `403` responses it also logs details to help locate which layer rejected the request:

- allow-listed response headers (`server`, `via`, `www-authenticate`, `content-type`, and a few gateway headers);
- the first 300 characters of the response body;
- a non-secret description of the credential that was sent: its length, the first 8 hex characters of its SHA-256, and whether it has outer whitespace or non-printable characters. The credential itself is never logged.

Compare the length and hash with your stored token to check that the value sent matches the one you tested. Note that an authentication guard that runs before your request logging can reject requests without leaving an application log entry.

## Minimal Example

```json
{
  "meta": {
    "name": "myProxyCrm",
    "displayName": "My Proxy CRM",
    "logFormat": "text/plain"
  },
  "auth": {
    "type": "apiKey",
    "scheme": "Bearer",
    "credentialTemplate": "{{apiKey}}",
    "encode": "none"
  },
  "requestDefaults": {
    "baseUrl": "https://api.example.com/v1",
    "timeoutSeconds": 30,
    "defaultHeaders": {
      "Accept": "application/json"
    }
  },
  "operations": {
    "getUserInfo": {
      "method": "GET",
      "url": "/me",
      "responseMapping": {
        "idPath": "body.id",
        "namePath": "body.name"
      }
    },
    "findContact": {
      "method": "GET",
      "url": "/contacts",
      "query": {
        "phone": "{{phoneNumber}}"
      },
      "responseMapping": {
        "listPath": "body.contacts",
        "item": {
          "idPath": "id",
          "namePath": "name",
          "phonePath": "phone",
          "typePath": "type",
          "createdDatePath": "created_at"
        }
      }
    },
    "createCallLog": {
      "method": "POST",
      "url": "/activities",
      "headers": {
        "Content-Type": "application/json"
      },
      "body": {
        "contact_id": "{{contactInfo.id}}",
        "subject": "{{subject}}",
        "body": "{{composedLogDetails}}",
        "start_at": "{{startTime}}",
        "end_at": "{{endTime}}"
      },
      "responseMapping": {
        "idPath": "body.id"
      }
    },
    "updateCallLog": {
      "method": "PATCH",
      "url": "/activities/{{thirdPartyLogId}}",
      "body": {
        "subject": "{{subject}}",
        "body": "{{composedLogDetails}}"
      }
    }
  }
}
```
