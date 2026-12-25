# Adding a New Connector

This doc covers the work beyond `ecosystem/submit-data-app.md`.

That submission doc is enough when you are only listing a data app on `/apps`.
It is not the full checklist for shipping a new connector inside DataConnect.

## Two cases

### 1. You are only submitting a data app

Follow `ecosystem/submit-data-app.md`.

Current rule:

- if your app submission uses valid protocol scopes
- and those scopes identify a platform token like `amazon`, `linkedin`, or `shop`
- the `/apps` card can derive required-source logos from those scope tokens
- no manual icon wiring is required for normal `.com` domains

Examples:

- `amazon.orders` -> `amazon` -> `amazon.com` -> Logo.dev
- `shop.orders` -> `shop` -> `shop.app` via registry override -> Logo.dev

Extra work is only needed for weird domains or custom branding rules.

### 2. You are shipping a new connector in DataConnect itself

This is bigger than app submission. Do this checklist.

## Connector checklist

### Upstream connector source

Add the connector in `PDP-Connect/data-connectors`:

- add the connector script
- add the connector metadata JSON
- publish the connector via the `data-connectors` release pipeline so it appears in the signed `connector-index.json`

DataConnect reads connector availability from the signed connector index published by `data-connectors`, not from app submissions.

## Local verification

The server inside DataConnect installs connectors from the signed index. The
repository keeps no copy of them. Start the app with `pnpm run tauri:dev`, add
the source, and start a sync.

## Identity metadata

Publish connector identity metadata in `data-connectors`:

- `consumer_metadata.display_name`
- `consumer_metadata.brand_domain`
- canonical `consumer_metadata.aliases`
- optional `consumer_metadata.default_scope`

## What should work with no extra human icon step

For a normal new platform, the intended happy path is:

1. connector metadata defines valid scopes
2. app submission uses those scopes
3. UI extracts the canonical platform token from the scope
4. UI derives the provider domain from the token or registry override
5. logo renders

That means "add a valid connector scope" should be enough for `/apps` card source logos in the common case.

## Verification checklist

- connector metadata contains the actual protocol scopes
- app submission uses those exact scopes
- `/apps` shows the required-source logos you expect
- if the source needs a canonical domain, alias, or default scope, it is published upstream in `data-connectors`

## Decision rule

Ask one question first:

- "Am I only listing an app, or am I shipping a connector in DataConnect?"

If it is app listing only:

- `ecosystem/submit-data-app.md` should usually be enough

If it is connector shipping:

- use this doc as the extra checklist
