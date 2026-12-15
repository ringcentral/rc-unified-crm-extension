---
title: "App Connect Developer Framework"
hide:
---

# App Connect Developer Guide

App Connect developers build CRM integrations and logging extensions for RingCentral communications.

There are two extension types:

| Type | Use it for | Primary docs |
| --- | --- | --- |
| Connector | Connect App Connect to a CRM or system of record. Connectors authenticate users, find contacts, create contacts, and log calls/messages. | [Connector quick start](getting-started.md) |
| Plugin | Process logging payloads before or alongside connector logging. Plugins can enrich data, transform payloads, or perform side effects. | [Plugin guide](plugins/index.md) |

<div class="bld-cta" markdown>
<div markdown>

**Build a connector in a couple hours using our Claude skill**
{: .bld-cta__title }

The App Connect Claude Plugin scaffolds, wires up, and tests a connector for you — auth, contact matching, call logging, and deploy included.
{: .bld-cta__desc }

</div>

[Get the Claude Plugin →](claude-plugin.md){ .bld-cta__btn }

</div>

## Connector Architecture

A connector has two parts:

| Part | Purpose |
| --- | --- |
| Manifest | Describes the connector profile, auth page, CRM URLs, log form fields, custom settings, server-side logging support, and optional features. |
| Server implementation | Exports connector interface functions such as `getUserInfo`, `findContact`, `createCallLog`, and `updateCallLog`. |

The shared runtime in `@app-connect/core` handles HTTP routes, user persistence, token refresh, managed auth, server-side logging orchestration, contact caching, plugins, logging composition, and optional MCP/appointment surfaces. Your connector code supplies CRM-specific behavior.

![Connector architecture diagram](../img/flow-architecture.png){ .mw-350 }

## Connector Modes

| Mode | Description |
| --- | --- |
| Code connector | A Node.js connector registered with `connectorRegistry.registerConnector()`. Best for custom CRM logic. |
| Proxy connector | A low-code JSON proxy configuration managed in the Developer Console. Best for simple REST APIs. |
| Interface-only connector | Individual functions registered with `connectorRegistry.registerConnectorInterface()`. Useful for composing methods without changing the original connector object. |

Start with the [quick start](getting-started.md), then use the [interface contract](interfaces/index.md) as the source of truth for server methods.

## What App Connect Provides

App Connect builds on RingCentral Embeddable and supplies:

- inbound and outbound calling workflows
- SMS, fax, voicemail, and shared SMS logging
- CRM contact lookup and call pop
- manual and automatic call logging
- optional server-side call logging
- custom CRM settings and admin-managed settings
- managed OAuth and managed API-key fields
- plugin execution before or alongside CRM logging
- optional appointment support for connectors that implement it

## Joint Client and Server Testing

Use the joint Playwright suite to reproduce problems that cross the extension and Server boundary. Check out both repositories, install their dependencies with `npm ci`, and install Playwright Chromium from the Client checkout with `npx playwright install chromium`.

From the Client checkout, run:

```sh
npm run test:e2e:joint
```

The runner uses the sibling `rc-unified-crm-extension` checkout by default. Set `AC_JOINT_SERVER_DIR` to use a Server checkout at another path. The selected Server checkout must include the joint test launcher. The runner builds both checkouts, runs the unpacked extension in headless Chromium, and starts the real Server and Pipedrive connector with a temporary SQLite database and simulated provider responses. The first scenario creates a call log and updates the same activity.

Playwright writes its results to `test-results-joint/` in the Client checkout. The scenario timeline includes both Git revisions, the extension events, Server responses, and the resulting CRM and database records. Failed runs retain a browser trace. Use `npm run test:e2e:joint -- --output <directory>` to keep results from a diagnostic rerun alongside the original failure.

For a diagnostic rerun, set `AC_JOINT_SERVER_TRACE=1` to include the Server request ID and trace action names. For breakpoints, set `AC_JOINT_DEBUG=1` and `E2E_HEADLESS=0` before running the same command. Playwright pauses before the first call event. Attach Node Inspector to the local address printed by the runner, set extension source breakpoints in Chromium DevTools, and resume in Playwright. The debug builds enable TypeScript source maps on both sides. Resume Server within the extension's 30-second HTTP timeout when a request is in flight.

## Main References

- [Manifest](manifest.md)
- [Authorization](auth.md)
- [Server API reference](server-api/index.md)
- [Download server OpenAPI spec](downloads/crm-server-openapi-public.json)
- [Connector interfaces](interfaces/index.md)
- [Proxy connector](proxy-connector.md)
- [Logging calls](logging-calls.md)
- [Logging SMS](logging-sms.md)
- [Contact matching](contact-matching.md)

