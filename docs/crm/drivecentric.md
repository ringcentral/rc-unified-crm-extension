# DriveCentric

App Connect links RingCentral calls and text messages to DriveCentric customer
records. The integration supports customer lookup and creation, user mapping,
inbound lead creation, call logging and updates, and individual SMS and MMS.
The connector uses DriveCentric Partner API v2.

## Setup and configuration

### Install the extension

Follow the [App Connect installation guide](../getting-started.md).

### Configure the server

Set these environment variables on the App Connect server.

```dotenv
DRIVECENTRIC_CLIENT_ID=<partner client ID for this environment>
DRIVECENTRIC_CLIENT_SECRET=<partner client secret for this environment>
DRIVECENTRIC_API_BASE_URL=https://preprod-partnerapigateway.drivecentric.io
```

The documented preproduction origin is the default. Obtain the production API
origin and separate production credentials from DriveCentric before changing
environments. Only HTTPS API origins under `drivecentric.io` are accepted. The CRM
hostname entered in the extension is never used as an API destination.

To use a private Developer Console profile, set `DRIVECENTRIC_PLATFORM_ID` to
the profile's complete Unique Identifier and restart the App Connect server. The
server registers that identifier alongside `drivecentric`. Use the local server's
active tunnel URL in the private profile. Developer Console supplies the connector
manifest and its authentication field definitions.

### Connect to DriveCentric

In App Connect settings, select your DriveCentric connector and connect using the
store GUID. Refresh the user list, then select your DriveCentric user.

The extension uses App Connect's API-key setup form for the store GUID and selected
CRM user GUID. Account-managed authentication shares the store ID and lets each
user select a CRM employee from the paginated user list. The form does not request
the partner client secret. The saved App Connect access-token field is a connection
sentinel; actual short-lived bearer tokens are obtained and renewed on the server.

Required DriveCentric access: token exchange, user list/search, customer
search/create, deal upsert, save-call-update, save-text-message, and customer notes. Agent-line
provisioning additionally needs its own scope/feature enablement and a fresh token
after enablement. An empty user list can indicate that the store feature is off.

In DriveCentric, its support/onboarding team must configure the relevant Phone/Text
provider as Partner, partner name/account, and an SMS-capable partner-controlled
store number. Agent direct lines can be set in the CRM or with the connector's
`setAgentLines({ user, entries })` helper. The helper validates digit-only numbers,
batches at 25, supports clearing a line, and preserves per-entry failures even on
HTTP 200. It is a programmatic provisioning helper; this change adds no public
provisioning route or automatic line synchronization.

## API reference summary

The following sections summarize the endpoints used by the connector and the
nearby Partner API v2 operations. Ask DriveCentric for access to the Partner API
reference and Telephony Partner Guide.

Paths below follow `/api/stores/{storeId}` except authentication. All implemented
requests explicitly include `api-version=2`.

| API area | Methods and paths | Relevant behavior | Connector usage |
| --- | --- | --- | --- |
| Authentication | `POST /api/authentication/token` | JSON `clientId`/`clientSecret`; response `idToken`, `tokenType`, `expiresInSeconds`. JWT lasts one hour; send `Authorization: Bearer {idToken}`. Environments and scopes are separate. | Server token cache, 60-second expiry buffer, concurrent exchange coalescing. |
| Users | `GET /user/list`, `GET /user/search` | Active employee records include `identifiers` and `integrations` with entity/type/value. List is fixed at 50 per page; advance `offset`, not `limit`. Search accepts `crmId`, DMS ID, phone, email, names. | Login validation, dynamic auth choices, admin user mapping. CRM GUID comes from the CRM identifier, never a DMS identifier. |
| Customer search | `GET /customers` | Phone/name/email/company/VIN search; at least one criterion required. Fixed 50-result pages. Returns customers, current open deal, and communication preferences. | Phone search uses digits without the country code. First/last-name search, pagination, duplicate removal. |
| Customer create | `POST /customers` | `{ customer: ... }`; creates a contact without a deal. Individual customers need first and last names. Phone types are Undefined, Home, Mobile, and Work. Email is optional. | Creates an Individual customer with a 10-digit Mobile phone and omits email. |
| Customer update | `POST /customers/{customerId}` | Omitted fields remain unchanged; explicit blank values clear them. Co-buyer/co-applicant data is not supported. | Documented for future use. |
| Customer contact methods | `POST /customers/{customerId}/contact` | Add/remove typed emails and phones. Blank values remove a method; omitted fields are untouched. | Documented for future use. |
| Communication subscriptions | `POST /customers/{customerId}/subscribe`, `POST /customers/{customerId}/unsubscribe` | Subscribe supports email/marketing/phone, with true meaning subscribe. Unsubscribe also supports text, with true meaning unsubscribe. Text opt-in is deliberately absent from subscribe and requires the supported consent flow. | No subscription writes. Logging a message does not change consent. |
| Deals | `POST /deal/upsert` | Full payload required; omissions can erase attribution/details/assignment. Always send source. Creation needs customer Partner ID; updates also need customer CRM ID and deal Partner ID. Vehicles are append-only. | First inbound call log upserts a phone lead scoped to the RingCentral call. |
| Customer appointments | `GET /customers/{customerId}/appointments`, `POST /customers/{customerId}/appointment`, `PUT /customers/{customerId}/appointments/{appointmentId}` | List/create/update appointments. Types include Sales, Delivery, Service, General, TestDrive. Sales/Delivery need a deal; creation cannot be in the past. Confirm/cancel/reschedule through update. | Not enabled in the connector manifest. |
| Store appointments | `GET /appointments` | Store-wide polling with scheduled/modified date filters and offset pagination. No appointment-created webhook. The prose mentions 180-day windows and up to 30 days ahead. | Documented for future use; see reference inconsistencies below. |
| Notes | `POST /customers/{customerId}/note` | `description`, optional `pinned`/`url`; returns `noteId`. Timeline attribution is the partner. A limited HTML subset/Markdown is accepted and sanitized. | Posts call summaries and selected SMS transcripts to the customer timeline. |
| Store hours | `GET /store-hours` | Date/modified filters and `nextPageToken`; response has UTC opening/closing times and `meta.nextPageUrl`. Requires certification-approved scope. | Documented for future use. |
| Agent lines | `POST /telephony/agent-lines` | `{ entries: [{ userId, agentLine }] }`; 25 entries maximum. Ten digits, or eleven starting with 1. Blank clears. Check `successCount` and `failures`. | Explicit provisioning helper. |
| Call logging | `POST /telephony/save-call-update` | Call GUID, 10-digit source and destination phone numbers, direction, start timestamp, duration seconds, optional status, summary/transcript, CRM customer/user GUIDs, call result. Deduplicates by call GUID. | In-progress and completed saves, later updates/dispositions, raw recording availability. |
| Text logging | `POST /telephony/save-text-message` | Message ID, phone numbers, body/media URLs, direction, customer/user GUIDs. Every POST creates a record; message ID does not deduplicate. | One record per individual RingCentral message, with a durable deduplication ledger. |
| Outbound requests | `POST /telephony/start-call`, `POST /telephony/send-text` | Routes the action through DriveCentric and its configured partner callback. Start-call returns a call GUID that must be reused. | Not invoked: RingCentral originates calls/texts and this connector logs them. |

## Call and message behavior

- Inbound logging searches DriveCentric by caller number before submitting an
  activity. A single match uses the customer's CRM GUID. Multiple matches require
  a customer selection. For a new caller the deal request creates the customer
  and lead together, using the supplied name or caller ID where available.
  Compatible App Connect clients defer inbound contact creation to the call endpoint.
- Each inbound call uses stable customer and deal Partner IDs. The server retains
  both IDs and the returned CRM IDs. If there is an existing customer, the request
  includes that customer's CRM GUID. The deal Partner ID identifies the lead for
  this call and keeps the customer's existing open deal separate. The lead uses
  `Phone` / `Lead` and leaves assignment to the dealership's routing.
- The first inbound call update follows the pinned customer note when the call
  has enabled details to include. App Connect keeps the CRM and Partner ID
  mappings in its database. Confirmed upserts and notes are reused on retry. A pending journal entry with
  an uncertain outcome requires reconciliation before retrying the corresponding write.
- Each partner-originated RingCentral call gets a deterministic GUID derived from
  API environment, store, RingCentral account, and call/session identity. Updates
  retain this GUID and include explicit CRM customer/user GUIDs. No ambiguous
  phone-only attribution is used. Assigned user tokens are checked against the
  same store, connector and RingCentral account; admin mappings are the fallback.
- The shared App Connect composer applies the call-detail settings to the summary.
  Updates omit previously composed sections that the user has since disabled.
  An empty summary is saved as-is. The structured call fields carry the call
  IDs, parties, timing, and result required for logging and attribution. The
  transcript field uses the enabled standard transcript or falls back to an
  enabled RingSense transcript. Outbound calls and later inbound summary edits
  post a separate customer timeline note.
  Identical timeline-note submissions for a call are deduplicated locally; edited
  summaries create a new timeline entry because the reference has no note-update
  endpoint. A note failure produces a warning while retaining the saved call ID.
- If a call party is missing a usable number, the connector can recover it from a
  RingCentral call leg that matches the direction and the other party's number.
  The number must be unique across matching legs.
- Call saves forward the supplied `status` string verbatim, including the `code`
  from RingCentral status objects. Call edits reuse the same call GUID. When a
  request has no status, the optional field is omitted unless attaching a recording.
  A pending duration starts at zero on create and preserves the saved duration on update.
- Recording attachment defaults to `RecordingAvailable` when the request has no
  status. DriveCentric expects that exact value to attach audio. When recording
  logging is enabled, create uses `logInfo.recording.link` and update accepts
  `recordingUrl` or `recordingDownloadLink`. DriveCentric's native
  audio import requires a direct HTTPS audio URL accessible without custom
  headers. DriveCentric fetches recordings asynchronously.
  Signed download URLs are forwarded verbatim and omitted from saved call snapshots.
- There is no documented call-read endpoint. `getCallLog` reads this connector's
  saved submission snapshot; external CRM edits are not reflected. Call snapshots
  and message/note deduplication records use `CacheModel` with no expiry. Preserve
  these records along with the database backups. A retention policy must preserve
  deduplication keys and account for call-update availability before purging data.
- SMS/MMS logging posts one message per request, including later messages in the
  same conversation. The ledger is shared across workers through a database unique
  key scoped by API environment/store/account/message/customer. HTTP rejections
  may be retried; uncertain outcomes (network failures, timeouts, 5xx, or failure
  to save the success marker) remain pending to prevent duplicate CRM messages.
  An operator must inspect the customer thread and reconcile the corresponding
  `drivecentric-message` cache record before retrying an uncertain submission.
  There is no automatic replay of uncertain submissions.
- Selected-message logging creates one unpinned customer timeline note with the
  selected text in chronological order. App Connect maps each selected message to
  the returned note ID. The `drivecentric-selected-message-note` cache record
  protects retries of the same selection and retains the note ID. Log MMS with
  attachments individually.
- The call record carries the full plain-text summary. Customer timeline notes
  use the same enabled details, with HTML for bold labels and line breaks and a
  1,000-character description limit.
- Current MMS integration accepts the raw image download URL supplied by core.
  Shared/group conversation logging, fax/voicemail message logging, appointment
  actions, live dialing callbacks, automatic agent-line sync, and consent updates
  are not implemented by this connector. Unsupported message flows fail
  explicitly. App Connect can save a call in progress when requested. An automatic
  notification at call start requires a separate live lifecycle integration.

## Reference inconsistencies and rollout checks

The two appointment GET descriptions are reversed relative to their routes:
the customer route is described as store-wide and the store route as customer-
specific. Confirm date-window semantics with DriveCentric before implementing
appointments. The guide's general text section says to log every message, while
its CRM-originated-text checklist says not to echo those texts back; a future
callback implementation needs explicit origin tracking to avoid loops.

User identifier `type`/`entity` are strings in the published user schema and the
sample uses placeholders. This connector accepts case-insensitive `CrmId`/`CRM`
GUID identifiers and rejects missing/ambiguous ones. Confirm real preproduction
user fixtures before enabling the store. API documentation alone does not verify
actual partner scopes, production origin, or dealership enablement.

No live RingCentral, DriveCentric, AWS, or analytics calls are made in tests.
Connector tests use Nock and local SQLite. App-level tests exercise manifest,
login, customer search, call create/read/update, and successive message logging.

```sh
npm run test:root -- tests/connectors/drivecentric.int.test.ts --runInBand
npm run test:e2e -- tests/e2e/drivecentric.test.ts
npm run typecheck
npm run typecheck:core
npm test
npm run test-coverage
npm run test:e2e
```

The shell is zsh/macOS, so these commands use `npm`; PowerShell users can use
`npm.cmd` as specified in the repository rules.
