---
title: Architecture
date: 2026-02-03
updated: 2026-12-02
---

# Architecture

## Overview

DataConnect is a desktop client that coordinates data export runs and app grants.
It is not a protocol participant; if a Personal Server is bundled, that server is
the on-chain participant.

This architecture exists to implement the Data Portability Protocol:
`docs/260121-data-portability-protocol-spec.md`. DataConnect extracts and stores
personal data locally so it can be used via the protocol, while keeping protocol
participation and on-chain responsibilities in the Personal Server.

Runtime boundaries:

- The Next.js console in `apps/console` serves the interface in a browser and
  in the desktop window.
- The Tauri shell starts and supervises the bundled console and PDPP reference
  server in managed mode. In attach mode it connects to an existing server.
  Tauri also owns the tray and the native startup, attach, recovery and
  password windows. Those windows load static HTML assets from `public/` and
  call their desktop commands over Tauri IPC.
- The reference server owns protocol state, storage, authorization and the
  owner APIs. Browser-backed collection uses a browser runtime and can use a
  local collector when the server runs elsewhere.

```text
 Browser ───────────┐
                    ├── HTTP ──► Next.js console ── HTTP ──► PDPP server
 Desktop webview ───┘                                       │
       ▲                                                    ▼
 Tauri shell ── supervises local services           Storage and collection
```

## Flow architecture

The console `/connect` route adds a data source. It routes to the source's
supported connection method, such as browser session, provider sign-in,
secret entry, or manual upload. It is distinct from approval of an app's
request to read data.

An OAuth client starts the app-approval flow at the server's
`/oauth/authorize` endpoint. For the hosted MCP challenge flow, the server
issues an opaque challenge and hands off to the console's
[`/consent` route](../apps/console/src/app/consent/page.tsx).

## State ownership

The server stores the authorization transaction, approvals, grants and
connection records. Console server components read this state over
authenticated HTTP. Client components hold the user's in-progress choices and
submit them through console actions. Desktop startup and sidecar state live
in the Tauri process.

## Auth + grant flow

1. The authorization server validates the request and prepares the consent
   challenge. The hosted MCP challenge flow sends the owner to
   `/consent?challenge=…` at the console origin chosen by the server.
2. The console verifies the owner session before reading the challenge. If
   sign-in is needed, the return path preserves the challenge.
3. The owner reviews the client and the requested data, then accepts or
   rejects. The console posts the decision to the server challenge endpoint.
4. The server validates the decision against the challenge and returns the
   client redirect. The server owns grant issuance and expiry.

The console entry and actions are in
[`apps/console/src/app/consent/`](../apps/console/src/app/consent/).
The server entry is in
[`reference-implementation/server/routes/as-authorize.ts`](../reference-implementation/server/routes/as-authorize.ts).

## Routing + deep links

Next.js App Router owns console routes. OAuth handoff uses HTTP redirects
between the server, console and requesting client. Native desktop links
received by Tauri are logged as unhandled by the desktop launcher. The
desktop window loads the console at its runtime origin.

## Personal Server

In managed desktop mode the shell starts the staged reference server and
console and waits for their readiness. In browser or attached deployments the
console uses the deployed server. Owner session and authorization checks are
enforced at the server boundary.

## Connected apps

The console reads pending approvals and connected app access from the
reference server. Removing access submits a server action that revokes
the grant or package through the authenticated owner API.

## Dev + mock boundaries

The console supports development-only fictional data through demo scenes such
as `?demo=calm`. See [Try sample data](../README.md#try-sample-data).
Production use reads and writes through the configured reference server.

## Where to add new apps

External apps integrate with the server's protocol and OAuth endpoints.
Use the [protocol spec](260121-data-portability-protocol-spec.md) for client
registration, authorization and data access.
