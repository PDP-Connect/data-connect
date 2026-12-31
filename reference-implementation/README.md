# PDPP Reference Implementation

This package is the forkable PDPP reference substrate in this repository.

It contains the current:

- authorization server and resource server
- Collection Profile runtime
- CLI
- reference manifests and sample connector
- executable black-box test suite

It is not the public site or the operator console. The public site in
`apps/site/` explains and showcases the reference implementation; the operator
console in `apps/console/` fronts a running instance. The runnable
implementation lives here.

## What it proves today

The current provider-connect story is intentionally thin and honest. It proves:

- standards-based discovery via RFC 9728 protected-resource metadata and RFC 8414 AS metadata
- PAR-backed request staging through `POST /oauth/par`
- public-client self-registration through `POST /oauth/register`
- a consent shell and approval surface for issued grants
- owner self-export through the device flow
- pre-registered and dynamically registered client paths for the current third-party connect flow

It does **not** yet prove:

- a full generic third-party authorization-code redirect flow
- a broader ecosystem profile beyond the currently advertised metadata and `authorization_details` type

## What this package is proving

The current reference is centered on one architectural claim:

- one engine substrate can support both a **native provider** realization and a **polyfill/connector** realization
- public source identity stays honest:
  - `provider_id` for native providers such as `Northstar HR`
  - `connector_id` for collected/polyfill sources such as Spotify
- owner self-export, client grants, and reference-only traces can all be exercised against the same running system

## Package layout

- `server/`
  - authorization server, resource server, metadata, consent, grant issuance, introspection
- `runtime/`
  - Collection Profile runner and related runtime helpers
- `cli/`
  - `pdpp` CLI for owner login, export, provider inspection, grant staging, and trace/timeline inspection
- `fixtures/seed-manifests/`
  - sample connector manifests plus the native `northstar-hr` manifest
- `test/`
  - black-box integration, metadata, CLI, event-spine, and Collection Profile conformance tests
- `lib/`
  - shared implementation helpers such as the durable event spine

## Primary surfaces

### Discovery

- `GET /.well-known/oauth-protected-resource`
- `GET /.well-known/oauth-authorization-server`

The bare AS/RS root (`GET /`) is content-negotiated:

- `Accept: application/json` (or `?format=json`, or no `Accept` header) returns
  the existing discovery-index envelope byte-for-byte. Existing JSON-shaped
  clients are unaffected.
- `Accept: text/html` returns a small operator/admin landing page that names
  this server, links to the well-known discovery endpoint above, and points at
  the operator console origin (taken from `PDPP_REFERENCE_ORIGIN`, defaulting
  to `http://localhost:3002`). The landing page is reachable from
  `reference-implementation` alone and does not require `apps/console` to be
  running. See `openspec/changes/split-public-site-and-operator-console`.

Protected-resource metadata includes advisory agent discovery. The generated
CLI command is:

```bash
npx -y @pdpp/cli connect <provider-url>
```

The no-owner-token completion path is prelaunch 0.x software but complete in
the reference flow.
Metadata sets `pdpp_agent_discovery.cli.no_owner_token` true when the AS can
complete owner-approved scoped token handoff without asking for an owner bearer
token.

### Client request start

- `POST /oauth/par`

### Client registration

- `POST /oauth/register`

Dynamic client registration is enabled **by default**. Public clients can
self-register supported public-client metadata without an initial access token.
Registration creates only a public `client_id`; it does not grant data access or
mint bearer tokens.

Overrides:

- `PDPP_DCR_INITIAL_ACCESS_TOKENS=token1,token2` - comma-separated initial
  access tokens for optional operator/bootstrap registration. If a caller sends
  a bearer token, it must be one of these tokens; callers can omit the bearer
  token for public self-registration.
- `PDPP_ENABLE_DYNAMIC_CLIENT_REGISTRATION=0` - explicitly disables DCR. The
  AS metadata then omits `registration_endpoint` and advertises only
  `pdpp_registration_modes_supported: ["pre_registered_public"]`.

Default pre-registered public clients seeded at startup are the product
clients `pdpp_cli` (the published CLI), `pdpp-web-dashboard` (the console's
operator bootstrap), `dataconnect-console` (the console's owner bearer) and
`dataconnect-connector-runtime` (the connector runtime's owner bearer). The
last two names are for the server's own pages and runtime. Its metadata does not
list them, and a device sign-in or a grant request under one of them is refused
with `invalid_client`. A script that needs an owner bearer signs in as
`pdpp_cli`. At each start the server ends the keys, grants, waiting requests and
event subscriptions under these two names, except its own keys. The
console and the connector runtime hold one owner bearer per subject, used again
while it has at least half its lifetime left, and the runtime keeps that
bearer in memory between runs. The
runtime keeps the bearer in its own process: connector child processes never
receive it. Each admitted run gets a random run-scoped credential
(`PDPP_BLOB_UPLOAD_TOKEN`) that is valid only for `POST /v1/blobs`, only for
that run's connector and connection, and only until the run ends. Connectors
built before that name read the same credential as `PDPP_OWNER_TOKEN`. The pre-registered set
is reference-local convenience; production deployments should supply their
own `preRegisteredPublicClients` option.

### Consent and grant issuance

- `GET /consent?request_uri=...`
- `POST /consent/review`
- `POST /consent/approve`
- `POST /consent/deny`

`POST /consent/review` returns the exact `approval_review` artifact and
`approval_review_revision`. Final `POST /consent/approve` sends the
`request_uri` and that revision only. Batch approval also sends
`confirm_reviewed_decision`.

The reference AS also exposes a stable owner-entry page at `GET /owner/login`.
It behaves as a small reference-only owner access hub:

- when `PDPP_OWNER_PASSWORD` is unset, it explains that placeholder auth is
  disabled and points operators at the hosted device approval UI
- when `PDPP_OWNER_PASSWORD` is set, it renders the owner sign-in form
- when already signed in, it becomes a signed-in landing page with device
  approval and sign-out actions

The sign-in page itself names only the product and what the password
protects. It does not print operator configuration. On a server, the
password comes from `PDPP_OWNER_PASSWORD` (see "Environment variables"
below). The desktop app keeps its owner password in the OS keychain and shows
it under Settings > Owner password. `POST /owner/logout` is listed under
"Stable owner-entry routes" below.

Several people can share one install. The install's existing owner becomes
person #1 and an admin, keeping their subject and password. While exactly one
person exists, the password alone signs in. From two people on, the sign-in
form always asks for a sign-in name: a missing or unknown name never signs
anyone in, even with the right password, and there is no fallback on the
sign-in page. Each person has their own password and a one-time recovery code
(`POST /owner/recovery-code` makes a new one, shown once; `GET/POST
/owner/recover` spends it, sets a new password and ends that person's sign-in
sessions and console or owner tokens; app approvals are not ended). A password
set in `PDPP_OWNER_PASSWORD` stays the first admin's and has no recovery code.
The way back in for an admin who lost both is a server command, not the
sign-in page: `reset-owner-password <sign-in-name>` resets that admin's sign-in
and refuses a person who is not an admin. An admin who joined through the
provider has no sign-in name and no password: `reset-owner-password --person
<person-id> --new-sign-in-name <name>` finds them by the id People shows, and
gives them the name with their first password. While `PDPP_OWNER_PASSWORD`
is set, the command refuses the first admin (change the variable instead) and
resets any other admin as usual. The server records which person
adopted the install and refuses to start if `PDPP_OWNER_SUBJECT_ID` names a
different subject; the error names that command. The server never reveals a
password: there is no reveal route, and a person chooses their own. Creating
a second person is not available yet; `GET/POST /owner/people/first-invite`
lets the admin pick their sign-in name and checks that everything on the
install is theirs first, in one transaction with the mark that allows
inviting.

### Owner self-export

- `POST /oauth/device_authorization`
- `GET /device`
- `POST /device/approve`
- `POST /oauth/token`

### Resource access

- `/v1/streams/...`
- owner and client queries under the current reference contract

### Change-history retention and `changes_since`

A `changes_since` token says "I hold every change up to version V". The server
answers it exactly or refuses it with `410 cursor_expired`; the client then
re-syncs from `beginning`, which is always accepted.

`PDPP_CHANGE_HISTORY_LIMIT` (default `0`, unbounded) bounds each stream's
`record_changes` history. A write at version `V` prunes rows at or below the
horizon `V - L`, keeping each live key's current row and its newest row at or
below the horizon. The horizon is stored per stream as
`version_counter.changes_floor`. A token below the floor, or a changes page
cursor whose snapshot is below it, expires. A bulk stream reset expires earlier
nonzero tokens: they carry the connection's `record_reset_generation`. A token
past the stream's head, as after restoring an older backup, also expires. If
writes after such a restore pass the old head before the client returns, its
token looks valid again, so a restore must also advance
`record_reset_generation` for every connection it rolls back.

Each request reads from one database snapshot (one read transaction on SQLite,
one `REPEATABLE READ` transaction on PostgreSQL), so a concurrent prune cannot
remove a baseline mid-read.

`scripts/compact-record-history.ts` raises the floor, in the same transaction as
its deletes, to the newest version that superseded a row it removes. It takes the
connection's write lock first. Run plan and apply back to back.

The first start after the upgrade adds the column and seeds every stream's floor
at its head: each stream's consumers re-sync once. Tokens issued before epochs
existed read as generation `0`, so they expire after any earlier reset.

### Expandable records

`GET /v1/streams/:stream/records` and
`GET /v1/streams/:stream/records/:id` support `expand=<relation>` only when
the stream manifest declares the relation under both `relationships[]` and
`query.expand[]`. Relationship metadata is descriptive; `query.expand[]` is
the public allowlist.

Expansion is one hop, grant-safe, and bounded. Expanded child records are
authorized through the child stream grant and projected to the child fields the
caller can read. `has_many` children use `expand_limit[relation]`, returning a
list object with `data[]` and `has_more`. Missing `has_one` children return
`null`; missing `has_many` children return an empty list.

The first-party Gmail manifest enables `messages -> message_bodies` and
`messages -> attachments`. Attachment expansion is grant-safe and field-scoped:
when the child `attachments` grant includes a hydrated `blob_ref`, the resource
server decorates it with `blob_ref.fetch_url`, and bytes are fetched only through
`GET /v1/blobs/{blob_id}` under the same grant. Metadata-only attachment records
continue to expose no bytes and no fabricated blob reference. Reverse/belongs-to
expansion such as `messages -> thread` remains deferred; clients can still query
directly by the relevant foreign key.

#### Relationship-key indexes

Expanding a relation (`expand[]=message_bodies`) finds the child rows by the child's own copy of the foreign key
(`record_json->>'<foreign_key>' = …`). Without an index that is a walk over the whole child stream. One index per
distinct `relationships[].foreign_key` in the installed manifests (declared in
`server/relation-key-index-declarations.ts`) makes it a keyed probe. Reads work without the indexes, only slower;
nothing depends on them.

**PostgreSQL.** The server builds the missing indexes in the background, once after start-up and again only when a
connector install, update or removal changes the declared set (it checks the catalog every five minutes, which is a
read, and builds only on a change). On a new database `records` is empty when the first connector is installed, so
that build takes no time; on an existing large one it is the build described below.
The builder (`server/postgres-relation-key-indexes.ts`):

- holds one advisory lock across all processes (a second process skips), on a dedicated connection, not the pool;
- builds one index at a time with `CREATE INDEX CONCURRENTLY`, which does not block reads or writes;
- before each build estimates what that index takes on the data volume and skips, with a logged reason, if less than
  that is free, if free space cannot be measured, or if there is nothing to estimate from. The estimate is the number of
  rows of `records` (`reltuples`, set by `ANALYZE`; autovacuum runs it) times the share of a sample of pages that carry the
  field (the index is partial) times the average width of the three keys (read from that sample, because `pg_stats`
  has nothing for `record_json->>'field'` until an index over it exists; the sample is sized from the row count so its 30,000-row limit rarely applies, and when it does the rows kept are a random draw of the sampled ones, not the first met; the sample is whole pages, which can differ from the rest of the table, so fewer than 500 rows from a table not read whole is called unknown, not an estimate, and is tried again later) plus 20 bytes of entry overhead, over a 90% fill;
  plus sort files of about the same size again unless `maintenance_work_mem` holds the whole sort; times 1.25. At least
  1 GiB is always required. A heap-based rule cannot do this: a store whose bodies live in TOAST has a small heap and
  wide keys. A table that was never analyzed has no row count, so the build defers, says so, and is retried (an empty
  table needs nothing). A sample with no matching row does not mean an empty index: relationship rows cluster by source
  and import, and a sample of whole pages can miss a compact one. One scan of `records` per pass settles every such field at once
  (`SELECT bool_or(<expression 1> IS NOT NULL), bool_or(<expression 2> IS NOT NULL), ... FROM records`, one read of each row, each
  expression tested, 30 s timeout shared by all of them, rolled back; so six absent fields cost one scan, not six). A field
  with none found is empty and is built on the floor. A field with a row found, or any field when the scan times out (a large
  table with no such row is read to the end), has no estimate, so that index defers and says why, while the others go on.
  Neither outcome clears by a short wait, so neither is retried on the quick timer: the server keeps the table's row estimate
  from that attempt and tries the field again when the estimate has moved by a quarter or more (up or down: the scan
  reads the whole table, so what it costs grows with the table, and what it found does not change until the table does; a
  quarter is the 1.25 margin the estimate itself carries), when the declared set changes, when an operator runs the
  build command (which has no memory and always scans), or on a slow re-check that does not depend on the row count (the rows that carry a rare key, and the lock state, can change while the total stays flat): an hour after the attempt, then after twice as long each time that still settles nothing, a day at most, and every such look scans again. Each such index has its own wait (kept by index name, like the learned deadlines): one that becomes unproven later gets its first look an hour after it did, whatever an older one's wait has grown to, and a look that is due joins any pass that starts for another reason, scanning only the fields that are due. A due look is known before anything is awaited, so it starts its pass without reading the row estimate, and that read is itself given up on after 10 s. Only one such read is out at a time: while one has not answered, later checks treat the estimate as unknown instead of starting another, and a stop lets any waiting check go. The read the server makes runs through `withPostgresTransaction` with phase bounds (`server/postgres-transaction.ts`): getting a connection, BEGIN, the 5 s `statement_timeout`, the query, COMMIT and ROLLBACK each have an 8 s client-side limit, because the connection pool sets no statement or connect timeout of its own. A connection whose call timed out, or whose ROLLBACK failed or timed out, is destroyed rather than returned to the pool, and a read that ends in an error frees the single-flight slot. The bounds are off by default, so other callers of `withPostgresTransaction` are unchanged. A pass that could not read the declared list keeps the last unsettled fields and their schedules. Like the learned deadlines it is kept in memory, so a restart starts it over. Slow growth adds up: the first attempt stays the basis until a
  retry. A table that was never analyzed, or whose sample cannot be read, still retries on the schedule below. With fewer than 30 matching rows in the sample the
  average width and the share are noise (thirty values is where a mean becomes reliable), so the estimate uses the
  widest key seen and an upper bound for the count, matched + 3 sqrt(matched) + 3. The report (no `--apply`) prints
  each estimate. The estimate trails the table by what changed
  since the last `ANALYZE`, which autovacuum keeps to about a tenth; the 1.25 covers that;
- waits at most 30 s for open transactions to end, then gives that attempt up (the operator command waits without limit);
- cancels a build that runs past its deadline, `relation size / 25 MB/s` with a floor of 10 minutes (about 70 minutes for a
  100 GB table), because a volume that slow is too busy for it. The relation size is the whole of `records` (heap, TOAST and indexes), because the build reads each row's `record_json`: a table whose bodies sit in TOAST has a small heap and a large read. A background deadline is one day at most (a relation of about 2 TB or more is held to that), however large the table or often it was doubled. A background pass that hits its deadline is retried with twice the deadline for that index (one day at most, then the same), never given up. The doubled deadline belongs to the index (by name, so by definition) and is cleared only when that index is built or is no longer declared, never by a skip for another reason such as an open transaction or low disk. It is kept in memory: a restart goes back to the scaled deadline, so a build that needs more than that is only reached again by the retries, or by the command, which has no deadline unless `--deadline-minutes` is given;
- drops an index left invalid by an interrupted build, or defined differently from the declaration (judged by
  `pg_get_indexdef`, not by name; a unique index of the same name and columns counts as different), and builds it again; the disk check credits the bytes of the index it is about to drop, since they are free by the time the build needs them; both that drop and the build are cancelled by Ctrl-C, a stop or the deadline (the deadline is also set on the server as the statement's own timeout, so it holds even when no cancel request gets through; at most one cancel request is in flight at a time, each is bounded to 5 s, and the next statement on the connection starts only after it has finished, so a late request cannot cancel it; a request that was sent and got no answer may still have been accepted, and a failed reset of the statement timeout leaves the session short, so in either case the connection is retired: nothing more runs on it, the pass ends with a retryable skip, and the next pass starts on a new connection), so a drop waiting on an old transaction cannot hold the pass; a cancelled build drops its partial index;
- yields to a booting process's schema bootstrap, which cancels a build in progress.

The server measures free space at `PDPP_PG_DISK_PATH`, else at the server's `data_directory` setting; the
compose files mount the database volume read-only at `/var/lib/pdpp-postgres-volume` for this. If the volume
cannot be read from the server, builds skip and say so; run the command below on the database host. When indexes
are still missing after the background pass, `GET /_ref/deployment` shows them in `postgres_relation_key_indexes` and
raises the `relation_key_indexes_missing` warning, with the reason the pass stopped.

A skip that can clear on its own (low disk, open transactions, another builder, a schema bootstrap) is retried with
backoff, each retry going through the same lock and disk check: after 1, 2, 4, 8 and 15 minutes, then three times after
30 minutes. After those, the check of the declared set that runs every five minutes tries again, no sooner than 30
minutes after the last attempt, for as long as the indexes are missing, so room that comes back later is used without a
restart or a manifest change. A blocked repair drop (`DROP INDEX CONCURRENTLY` of an invalid or differently defined
index) is a skip of this kind; any other drop error is a failure of that index. A pass that fails as a whole (it cannot connect, or its catalog read fails) counts as an attempt of the
declared set it was started for, and is tried again by that check no sooner than 30 minutes later, not at once. A skip
that cannot clear by itself (free space not measurable) and a failure of one index are not retried
until the declared set changes or the server restarts; a retryable skip in the same pass (index B skipped for low disk after
index A failed) is still retried, and retries A with it. The retry pacing is kept in memory, so a restart tries again at
once. The deployment diagnostics say when the next attempt is.

**Build now.** From the repository root, with `PDPP_DATABASE_URL` set:

```
pnpm --dir reference-implementation run build:relation-key-indexes                    # report only
pnpm --dir reference-implementation run build:relation-key-indexes --apply [--field=message_id] [--data-dir=<path on the database volume>]
```

It is the same builder, so it has the same guarantees; the default run changes nothing and prints what is missing, the
disk headroom needed and measured, and how to build. Exit code 0: built (or a report); 1: a build failed; 2: skipped
or refused; 130: cancelled (Ctrl-C drops the partial index).

**SQLite.** `CREATE INDEX` holds the database's one write lock for the whole build, and the driver is synchronous, so
a save that lands in a background build would wait for it with the whole server blocked, and fail after the 30 s busy
timeout if the build is slower than that. There is no background build. The size of `records` decides
(`server/sqlite-relation-key-indexes.ts`):

| Records | What happens |
|---|---|
| up to 200,000, counting rows times the indexes to build (one index over 200,000 rows, or ten over 20,000), and up to 1 GiB of database file times the indexes to build (`SQLITE_INLINE_BUILD_MAX_BYTES`, so large bodies under the row line count) | built on the spot, at start-up or later; about one to two seconds in all |
| more than either | built once at start-up, before the server listens, when nothing saves; the log gives an estimate and the desktop app and hosted console keep showing "Starting", with a note that says why. While the app runs it is not built; the next start builds it |
| more than 100,000,000 rows times indexes to build | not built at start-up either (`SQLITE_START_BUILD_MAX_ROW_INDEXES`, about 560 s at the slowest measured rate, inside the platform's start-up limit); the log says the store belongs on PostgreSQL |

Measured, building the index on a second connection (a worker thread) while the first did an indexed read every 5 ms
and a save every 100 ms. This is why the build is not moved to the background: it saves the owner about the seconds a
start-up build costs once, and a save in the window waits that long with the server blocked, or fails:

| Records | Build | Reads meanwhile | A save in the window |
|---|---|---|---|
| 1,000,000 | 1.7 s | unaffected (worst 2.5 ms) | waited up to 1.5 s |
| 2,000,000 | 4.6 s | unaffected (worst 1.8 ms) | waited 4.4 s |
| 3,000,000 | 19.5 s | fine (worst 56 ms) | waited 18.3 s, server frozen |
| 8,000,000 | 44.5 s | fine (worst 345 ms) | failed ("database is locked") after the 30 s timeout; server frozen 32 s |

On SQLite, `filter[<foreign key>]=` is evaluated in JavaScript over the stream's rows, so these indexes serve the
expansion only. A start-up build can take tens of seconds on a very large store, so every wait for the server to be
ready is scaled to the size of the database file (`src-tauri/src/startup_wait.rs`, `deploy/railway/core-supervisor.ts`).
While that build runs the server leaves a one-line note, "Preparing your records. This happens once and can take a
minute.", in `<database>.preparing-records` (or `PDPP_REFERENCE_PREPARING_FILE`), and removes it when the build ends
(`server/preparing-records-marker.ts` owns the words). The desktop start-up window and the hosted console's starting
page show that line under "Starting", so a long start says why.

### Filtered retrieval

`GET /v1/search` and `GET /v1/search/semantic` accept record-list compatible
`filter[...]` parameters only when the request names exactly one `streams`
value. Exact filters apply to authorized top-level scalar fields. Range filters
must be declared by the named stream under `query.range_filters`, so clients
should inspect stream metadata before sending `filter[field][gte|gt|lte|lt]`.

Cross-stream filtered search, public relevance scores/reranking, and
caller-controlled hybrid ranking are intentionally deferred.

### Semantic retrieval

`GET /v1/search/semantic` is an experimental optional extension. In normal
local operation (`pnpm run dev` or this package's `dev`/`server` scripts), the
reference uses a local Transformers.js embedding backend by default:

- backend mode: `PDPP_SEMANTIC_EMBEDDING_BACKEND=local`
- default profile: `PDPP_EMBEDDING_PROFILE_ID=minilm`
- default model: `Xenova/all-MiniLM-L6-v2`
- dimensions / metric: `384` / `cosine`
- default dtype: `PDPP_EMBEDDING_DTYPE=q4`
- default cache: `reference-implementation/.cache/transformers`

The first semantic backfill downloads model files unless
`PDPP_EMBEDDING_DOWNLOAD_ALLOWED=0` is set. Tests and programmatic `startServer`
calls keep the deterministic stub backend unless they opt into operational
defaults with `PDPP_REFERENCE_OPERATIONAL_DEFAULTS=1`; the stub is only for
deterministic exact-match assertions and does not claim paraphrase or
multilingual behavior.

Operators can switch profiles without changing the public API:

- `PDPP_EMBEDDING_PROFILE_ID=minilm` - compact English-biased default.
- `PDPP_EMBEDDING_PROFILE_ID=multilingual-minilm` - multilingual MiniLM profile
  suitable for Italian-language data.
- `PDPP_EMBEDDING_MODEL_ID=...` - override the Hugging Face model ID.
- `PDPP_EMBEDDING_CACHE_DIR=...` - override the local model cache.
- `PDPP_SEMANTIC_EMBEDDING_BACKEND=stub|local|disabled` - force a backend mode.

Changing the profile/model/dtype/dimensions/metric invalidates existing
semantic vectors. The reference reports `index_state: "stale"` or `"building"`
and rebuilds from stored records; it does not require connector re-ingest.
Use `/deployment` or `GET /_ref/deployment` to inspect backend
availability, cache state, active language bias, participating semantic fields,
and warnings such as zero participation or a rebuilding index.

For reference inspection, successful and route-level rejected `/v1/streams`, `/v1/streams/:stream`, `/v1/streams/:stream/records`, and `/v1/streams/:stream/records/:id` responses also expose:

- `Request-Id`
- `PDPP-Reference-Trace-Id`

That pair lets a caller correlate a live query response to `GET /_ref/traces/:traceId` without widening the `_ref` surface itself.

### Reference-only debugging surfaces

- `GET /_ref/traces/:traceId`
- `GET /_ref/grants/:grantId/timeline`
- `GET /_ref/runs/:runId/timeline` (`?newest=true`: the last events instead of the first)
- `GET /_ref/dataset/summary`

These `_ref` endpoints are intentionally reference-only artifacts, not core PDPP protocol requirements.

Use `pdpp ref ...` for CLI inspection, for example:

```bash
pdpp ref run timeline <run-id>
pdpp ref grant timeline <grant-id>
pdpp ref trace show <trace-id>
```

From a local repo shell, prefix those examples with `pnpm exec` unless you have
linked or installed a `pdpp` binary into PATH:

```bash
pnpm exec pdpp ref run timeline <run-id>
```

`GET /_ref/dataset/summary` returns a live aggregate description of what the
substrate is holding: connector count, stream count, live record count, and
three separately-labeled byte totals (`record_json_bytes` for live payloads,
`record_changes_json_bytes` for retained change history, `blob_bytes` for
blobs), summed into `total_retained_bytes`. Counts exclude soft-deleted
records. The response also carries two pairs of temporal bounds:
`earliest_record_time` / `latest_record_time` are real-world timestamps
mined from record payloads via each stream's manifest-declared
`consent_time_field`, and `earliest_ingested_at` / `latest_ingested_at` are
the substrate's own `emitted_at` bounds (when the runtime wrote each row).
Plus a top-3 `top_connectors` list. Used by the operator-console hero band.

Time-bucketed aggregate reads are manifest-declared: a stream supports
`group_by_time` only for fields listed in its connector manifest's
`query.aggregations.group_by_time` array, and registration rejects entries that
are not string `date` or `date-time` fields.

### Reference-only owner-auth placeholder

The reference ships a minimal local-only owner-auth placeholder for the current owner/operator browser surfaces. It is **not** part of the PDPP protocol and is **not** a finished owner-auth product.

Environment variables:

- `PDPP_OWNER_PASSWORD` - if set, the current owner/operator browser surfaces below require a valid owner session. If unset, the server keeps its current open local-dev behavior.
- `PDPP_OWNER_SUBJECT_ID` - optional. Defaults to `owner_local`. When placeholder auth is enabled, this value is the owner subject id used for every approved grant and device authorization; any `subject_id` submitted from a form or JSON body is ignored.
- `PDPP_ACCESS_TOKEN_LIFETIME_SECONDS` - separate from owner authentication; sets the lifetime of refresh-family-linked OAuth access tokens to a whole number between 5 and 600 seconds (default 600 when unset or empty). Invalid values prevent server startup. Existing grant-bound tokens without a refresh family and owner sessions are unaffected.
- `PDPP_ONE_TIME_ACCESS_SECONDS` - how long one-time access can read, a whole number between 5 and 86400 seconds (default 86400, 24 hours, when unset or empty). Invalid values prevent server startup. It can only be shorter than the 24 hours that the approval pages state.

Routes gated by the placeholder (when enabled):

- `GET /consent`, `POST /consent/review`, `POST /consent/approve`, `POST /consent/deny`
- `GET /device` (shows the code-entry form; checks nothing), `POST /device/lookup` (checks a typed code against the per-owner budget), `POST /device/approve`, `POST /device/deny`
- clean owner-console routes (via the composed console origin)
- every reference-only `_ref` read (`GET /_ref/*`) and mutation (`POST/PUT /_ref/*`). When `PDPP_OWNER_PASSWORD` is unset, `_ref` routes preserve the open local-dev behavior. When set, callers must present an owner session - the dashboard already forwards the `pdpp_owner_session` cookie, and CLI callers can pass the same value via `PDPP_OWNER_SESSION_COOKIE`.

Stable owner-entry routes:

- `GET /owner/login` - owner access page (supports a safe same-origin `return_to` query parameter). When placeholder auth is disabled it renders an honest disabled-state landing page; when enabled it renders either the sign-in form or a signed-in landing page.
- `POST /owner/login` - when placeholder auth is enabled, submits the owner password (and the sign-in name once several people share the install); on success sets a signed HTTP-only session cookie (`pdpp_owner_session`, 30 days of idle time; each use extends it to 30 days from that use, up to 90 days after sign-in; setting `PDPP_OWNER_SESSION_TTL_SECONDS` makes the lifetime exactly that, `SameSite=Lax`, `Secure` when served over HTTPS) and redirects to `return_to`
- `POST /owner/logout` - clears the session cookie when present
- `GET /owner/session` - body-less admission check: `204` when the request would pass the owner-session gate (a valid session, or the open local-dev posture), otherwise the same `401` / login redirect as a protected route. A server that forwards the browser's cookie but cannot validate it itself (the console in a split deployment) asks this before it uses owner authority.

Unauthenticated HTML requests to the protected routes redirect to `/owner/login?return_to=...`; non-HTML callers receive an honest `401` with error code `owner_session_required`.

The placeholder is intentionally narrow:

- no user table, no external IdP, no multi-user auth
- owner sessions are stored in the database and are not bound to the password. Changing `PDPP_OWNER_PASSWORD` and restarting leaves existing sessions and owner bearers valid; revoke them under Settings > Owner sessions. A password change in the DataConnect desktop app restarts the server and revokes every owner session and bearer. A change through `/owner/password/change` (the app-managed password) keeps the session that made it and revokes the others
- public protocol surfaces (`/oauth/par`, `/oauth/register`, `/oauth/token`, `/v1/*`, `/.well-known/*`) are **not** gated
- the placeholder is still not a durable owner-auth story; it is only the current reference-local browser/session gate

### Config precedence: stored values vs. environment variables

Most config keys have exactly one precedence rule, implemented once in
[`server/stores/config-precedence-resolver.ts`](server/stores/config-precedence-resolver.ts)
(`createConfigPrecedenceResolver`):

> An env var is read only when the config store has no value for that key and
> the key is not on the platform-owned list; everywhere else, once the owner
> has set a value through the UI, that stored value wins even if the env var
> is still present, and the env var is consulted again only if the stored
> value is cleared.

Three exceptions:

- **Platform-owned keys** (`PORT`, `AS_PORT`, `RS_PORT` today) never consult
  the store at all — env always wins, so the UI can never fight the platform
  that injects them (Railway/PaaS `PORT` injection, or the `core` image's
  internal AS/RS supervisor ports).
- **Bootstrap values** — `PDPP_DATABASE_URL` (or `PDPP_STORAGE_BACKEND=sqlite`
  + `PDPP_DB_PATH`), `PDPP_OWNER_PASSWORD`, `PDPP_CREDENTIAL_ENCRYPTION_KEY` /
  `_FILE`, and `PDPP_REFERENCE_ORIGIN` — can never come from the store, because
  each is needed before the store can be read (it names the database, decrypts
  it, or classifies hosted/local deployment before any store lookup) or
  because storing it would let store-write access grant itself store-read
  access. These are read directly from `process.env`, never through this
  resolver.
- **Browser notification (Web Push) keys** are generated by the server and
  stored encrypted with the credential encryption key
  ([`server/web-push-key-config.ts`](server/web-push-key-config.ts),
  `resolvePersistentWebPushConfig`, the one place that picks the active pair).
  `PDPP_WEB_PUSH_VAPID_PUBLIC_KEY` and `PDPP_WEB_PUSH_VAPID_PRIVATE_KEY` are an
  optional operator override: when both are set they win over the stored
  pair; when only one is set, notifications stay off. Without a credential
  encryption key and without the override, notifications are off and the
  console says the encryption key is missing.

`createDeploymentConfigResolver` (in
[`server/stores/provider-app-config-store.ts`](server/stores/provider-app-config-store.ts))
is the shipped, tested instance of this rule for provider OAuth app config
(`identityGroup`/`logicalKey`-scoped); it is implemented in terms of the
generic resolver above. No provider-app-config key is platform-owned, and
none has an environment variable: Google app details are entered in Settings.

This PR lands the rule, its generic form, and the platform-owned exception —
it does not migrate additional env vars into the store. `PDPP_INSTANCE_NAME`,
`PDPP_TRUSTED_HOSTS`/`PDPP_TRUSTED_PROXIES`, operational limits
(`PDPP_MANUAL_UPLOAD_MAX_BYTES`, `PDPP_BLOB_UPLOAD_MAX_BYTES`, `PDPP_RECORD_REJECTION_*_QUOTA_BYTES`,
`PDPP_CHANGE_HISTORY_LIMIT`), feature toggles
(`PDPP_ENABLE_DYNAMIC_CLIENT_REGISTRATION`, `PDPP_DCR_INITIAL_ACCESS_TOKENS`,
`PDPP_ENABLE_STREAM_PLAYGROUND`), and owner-session policy
(`PDPP_OWNER_SESSION_TTL_SECONDS`, `PDPP_OWNER_SAMESITE`,
`PDPP_OWNER_FORCE_SECURE_COOKIES`) are candidates for the same treatment, but
that migration is a separate, larger, not-yet-scoped change. There is no
`PDPP_BIND_HOST` env var in this server today — `bindHost` is an in-process
start option, not a config-store or bootstrap candidate.

A file sent to `POST /v1/blobs` can be up to 2 GiB (2,147,483,648 bytes).
The separate runtime spool for `host_blob_write` still takes at most 32 MiB. To change
the HTTP limit, set `PDPP_BLOB_UPLOAD_MAX_BYTES` to a positive whole number of bytes
on the server and console. The server passes the limit to connector runs. The
50 MiB limit for a batch of records stays the same. Files larger than 8 MiB
are stored in pieces. Back up the whole database. A server from before this
change can still start, but cannot return the contents of those files.

Two uploads can send data at a time. After a minute in the queue the server
answers with HTTP 503 and a one-second retry delay. The built-in sender waits
for HTTP 100 before it starts reading the file and retries a busy queue twice.

Deleting the last reference makes the file unreadable immediately. The server
checks for work every second and frees up to 16 MiB per transaction, with a
short pause between groups. It resumes after a restart and retries failed
cleanup after five seconds. If an upload process dies, its unfinished file
becomes eligible after at most ten minutes. That allows twice the five-minute
idle timeout. A running writer renews its lease with each group and while
paused. The database can reuse the space without reducing its file size.
For PostgreSQL on a separate volume, set `PDPP_PG_DISK_PATH` to its mount
point on the server so the free-space check measures the right volume.

When the reference listener binds to loopback and `PDPP_TRUSTED_PROXIES` is
unset, it accepts the bundled console's forwarded host/protocol pair from
`127.0.0.1` or `::1` only. Other forwarded headers are still discarded under
this default. Set `PDPP_TRUSTED_PROXIES` explicitly (even to an empty value)
to control the trust list yourself, with no implicit entries. A non-loopback
bind does not gain implicit proxy trust.

### Reference-only hosted-UI layer

Server-rendered HTML pages (`GET /consent`, `GET /device` and its result pages, `POST /consent/approve`/`deny` result pages, and the stable owner-entry page at `GET /owner/login`) all go through a small shared hosted-UI module, [`server/hosted-ui.ts`](server/hosted-ui.ts). That module renders the DataConnect product mark and wordmark (plus the `PDPP_INSTANCE_NAME` label when one is set) with the PDPP typography, reuses the `data-surface="human"` / `data-surface="protocol"` language from `packages/pdpp-brand/styles/base.css`, and serves a single shared stylesheet at `GET /__pdpp/hosted-ui.css`.

This hosted-UI layer is **reference-only** implementation support. It is **not** a PDPP protocol surface; clients and providers never need to fetch `/__pdpp/hosted-ui.css` or consume any of the `hosted-ui-*` class names. The React/Next public site in `apps/site/` and operator console in `apps/console/` remain the canonical app-layer design-system surfaces.

## How to use it

### Reference hosting modes

The reference now supports two deliberate local hosting modes:

- `direct` - AS on `:7662`, RS on `:7663`; best for protocol debugging, conformance-style testing, CLI, and agents
- `composed` - one browser-facing origin (default `http://localhost:3002`) proxying the internal AS/RS; best for the dashboard, owner flows, and demos

The shared topology inputs are:

- `PDPP_REFERENCE_MODE=direct|composed`
- `PDPP_REFERENCE_ORIGIN=http://...` for the browser-facing origin in composed mode

Legacy `AS_PUBLIC_URL` / `RS_PUBLIC_URL` overrides still work, but the preferred local/product path is the explicit composed-mode pair above.

### Same-origin local reference composition

The preferred local reference-product entrypoint is now the composed browser
origin at `http://localhost:3002`.

Run the full local stack from the repo root:

```bash
pnpm dev
```

In that mode:

- the Next app serves the browser-facing origin on `http://localhost:3002`
- the internal AS/RS still listen on `:7662` / `:7663`
- the browser-facing origin proxies the reference namespaces:
  - `/.well-known/*`
  - `/oauth/*`
  - `/v1/*`
  - `/_ref/*`
  - `/owner/*`
  - `/device`
  - `/consent`
  - `/__pdpp/hosted-ui.css`
- when `PDPP_OWNER_PASSWORD` is set, `/owner/*` and the clean owner-console routes share the
  same `pdpp_owner_session` cookie on the browser-facing origin

If you only need the backing AS/RS side of that composed setup while the web
app is already running, start this package in composition mode:

```bash
pnpm --dir reference-implementation dev
```

That mode sets `PDPP_REFERENCE_MODE=composed` and defaults
`PDPP_REFERENCE_ORIGIN` to `http://localhost:3002`, so the internal AS/RS
still listen on `:7662/:7663` while advertising the browser-facing origin in
metadata, device verification URLs, and PAR authorization URLs.

### Standalone reference server

The reference server imports built output from the `@pdpp/connector-protocol`
and `@pdpp/collector-runtime` workspace packages
(`packages/connector-protocol`, `packages/collector-runtime`). A root-level
`pnpm install` builds both automatically via their `prepare` scripts — if you
ever see `ERR_MODULE_NOT_FOUND` for one of those packages' `dist/` files (for
example after a partial install instead of a plain
`pnpm install` at the repo root), rebuild them directly:

```bash
pnpm --dir ../packages/connector-protocol run build
pnpm --dir ../packages/collector-runtime run build
```

Run the server:

```bash
pnpm --dir reference-implementation run server
```

That starts the AS/RS directly on their own listen ports (`:7662` / `:7663`)
without the composed browser-facing console origin.

If you need to force direct mode while other composition-oriented env is set in
your shell, run:

```bash
PDPP_REFERENCE_MODE=direct pnpm --dir reference-implementation run server
```

Inspect the CLI:

```bash
pnpm --dir reference-implementation cli --help
```

Run the test suite:

```bash
pnpm --dir reference-implementation test
```

Verify the generated contract artifacts are current:

```bash
pnpm reference-contract:check-generated
```

### Docker Compose reference stack

For an end-to-end operator runbook (Docker host or RunPod CPU Pod, env vars,
dashboard verification, MCP wiring), see
[`deploy/docker/README.md`](../deploy/docker/README.md).

The notes below describe the locally built development topology, not the
supported self-hosted deployment. The separate reference and console images
are not published for download. For the released bundled Core image, installation,
updates and rollback, use the [Docker deployment guide](../deploy/docker/README.md).

For the root Compose development stack, build the images locally. See the
[locally built reference server notes](../deploy/docker/README.md#a-reference-server-you-built-yourself).

Open `http://localhost:${PDPP_WEB_PORT:-3002}` for the browser-facing reference origin. The
Compose stack runs:

- `reference` - one AS/RS process, AS on `:7662`, RS on `:7663`
- `web` - the Next app on container `:3000`, mapped to host `${PDPP_WEB_PORT:-3002}` by default,
  proxying the AS/RS in composed mode

To test the owner-present n.eko interaction-streaming backend, use the
reference-stack wrapper. It always includes the n.eko Compose overlay and the
`neko-dynamic` profile, then verifies that the running `reference` container
received the managed browser-surface configuration:

```bash
pnpm docker:neko
```

Then open `http://localhost:${PDPP_WEB_PORT:-3002}/stream-playground?backend=neko`.
The overlay runs n.eko in the reference container's network namespace, so the
reference process uses the loopback `http://127.0.0.1:8080/neko` target. The
browser still uses the same public origin through the reference `/neko/*`
proxy, including WebSocket upgrade traffic.

The overlay builds a thin local image on top of the pinned upstream n.eko
Chromium image. That layer only overrides the Chromium launcher/supervisor
entry so Chromium runs with the container-required `--no-sandbox` flag and the
same `/neko` path-prefix health shape used by the proxy.

The playground is disabled in production-mode builds unless
`PDPP_ENABLE_STREAM_PLAYGROUND=1` is set. The n.eko Compose overlay sets that
flag for both `web` and `reference`; the default Compose stack does not. The
overlay also sets `PDPP_NEKO_PROXY_AUTOLOGIN=1`, which lets the token-scoped
entry route pass dummy noauth `usr`/`pwd` query params to n.eko so the owner
lands directly in the WebRTC control surface instead of a sidecar login form.

For phone/LAN testing, set `NEKO_WEBRTC_NAT1TO1` in `.env.docker` to the host
IP the device can reach and allow `NEKO_WEBRTC_PORT` over both TCP and UDP.
The HTTPS route and `/neko/*` proxy cover page/signaling traffic; WebRTC media
still needs reachable ICE candidates. For public-device or LTE testing where
direct candidates may fail, start the authenticated coturn fallback:

```bash
pnpm docker:neko:turn
```

Set `TURN_PUBLIC_IP` and `NEKO_WEBRTC_ICESERVERS` in `.env.docker` to the
public address and TURN credentials for that host. TURN is a relay fallback and
adds bandwidth/latency only when WebRTC selects it; direct LAN/public candidates
remain the preferred path when they work.

The root Compose file names the locally built reference and console images.
Those names are not published release channels. For version tags and a durable
self-hosted deployment of the bundled Core image, see the
[Docker deployment guide](../deploy/docker/README.md#storage-and-upgrades).

The important topology rule is that `PDPP_REFERENCE_ORIGIN` is what the
browser uses, while `PDPP_AS_URL` and `PDPP_RS_URL` are container-internal
service URLs. The default Compose values are:

```bash
PDPP_REFERENCE_ORIGIN=http://localhost:3002
PDPP_AS_URL=http://reference:7662
PDPP_RS_URL=http://reference:7663
```

Do not use `localhost` for cross-container AS/RS calls; inside Docker,
`localhost` means the current container.

Persistent mounts are defined for:

- `packages/polyfill-connectors/.pdpp-data/` bind-mounted to `/var/lib/pdpp`,
  with `PDPP_DB_PATH` at `/var/lib/pdpp/pdpp.sqlite`
- `PDPP_EMBEDDING_CACHE_DIR` at `/var/cache/pdpp/transformers`

### Connector catalog and air-gapped preload

The reference Docker image does not bundle `@pdpp/polyfill-connectors` or a
default connector source list. A new instance starts with an empty installed
connector state. The owner console reads the verified catalog at
`GET /v1/owner/connector-install/catalog`; an owner can install a selected
digest, after which the server activates the verified immutable root and adds
its manifest to the source catalog.

For an air-gapped deployment, set `PDPP_CONNECTOR_PRELOAD_DIR` to a mounted
directory containing connector-install state prepared by the normal verified
installer. The directory uses the install module's layout:

```text
$PDPP_CONNECTOR_PRELOAD_DIR/
├── connector-install-state.json
└── connectors/<connector-id>/<sha256:digest>/
    ├── profile/collection-profile.json
    ├── dist/collection-profile.mjs
    └── provenance.json
```

The state file must contain the installer-produced hashes, provenance, digest,
and entrypoint metadata. Do not hand-edit it or copy an unverified connector
tree. The preload directory is used as the file-backed install store, so it
must be writable when the service updates catalog high-water state; mount it
read-only only when no catalog refresh or install operation is needed.

Durable connector artifacts — the Slack workspace archive, downloaded
statement PDFs — resolve under `PDPP_CONNECTOR_ARTIFACT_ROOT`, which Core
pins to `/var/lib/pdpp/connector-artifacts`. They are on the volume above; no
separate mount is needed. Outside a container, with neither that variable nor
`PDPP_DB_PATH` set, they fall back to `~/.pdpp/connector-artifacts` and each
run says so in its log. See
`packages/polyfill-connectors/src/connector-artifact-root.ts`.

The first boot may download the default MiniLM model into the embedding cache.
Set `PDPP_EMBEDDING_DOWNLOAD_ALLOWED=0` if you want to avoid that and accept
the corresponding deployment diagnostic warning until the cache is prewarmed.

Secrets must be supplied at runtime through environment variables,
`.env.docker`, or Docker secrets. Do not bake `PDPP_OWNER_PASSWORD`, connector
passwords, tokens, cookies, or DCR initial access tokens into images. The
repo-root `.env.local` remains a local development convenience, not a Docker
or production posture.

### SQLite encryption boundary

The managed DataConnect desktop stack always supplies a database key from the
OS keychain as PDPP_DATABASE_ENCRYPTION_KEY to the RI child at spawn time.
Desktop SQLite storage is encrypted at rest with no user setting or opt-out.
Existing plaintext desktop vaults are migrated on startup with a verified
backup and rollback path.

Self-hosted and Docker deployments intentionally remain plaintext when
PDPP_DATABASE_ENCRYPTION_KEY is absent. They have no desktop OS keychain, and
their database-key lifecycle is not defined by this release. Do not treat the
absence of the variable as permission for a desktop install to mint a
replacement key: an encrypted vault fails closed until its original key is
restored.

Browser-based polyfill connectors are not clean-room portable demos. They need
persistent browser profiles and remain subject to upstream anti-bot behavior.
Mount any optional local connector inputs, such as Slack archives, explicitly
when testing those connectors.

Slack imports require `slackdump` v4.4.2 (AGPL-3.0). The `core`, `core-browser`,
`railway-core`, and `platform-core` Docker images ship `slackdump` bundled by default.
Source tree and license: bundled at `/usr/local/share/slackdump/` in the image
(LICENSE.agpl-3.0.txt, SOURCE_URL, SLACKDUMP_BIN=/usr/local/bin/slackdump).

To override with a different `slackdump` build or version, set `SLACKDUMP_BIN`
to point at an alternative executable on `PATH` or an in-container path. For
Docker runs, you can mount a host directory via `PDPP_DOCKER_SLACKDUMP_DIR`
in `.env.docker`:

```env
PDPP_DOCKER_SLACKDUMP_DIR=/home/user/go/bin
SLACKDUMP_BIN=/opt/pdpp-tools/slackdump/slackdump
```

`docker-compose.yml` lets the Slack connector read `SLACKDUMP_BIN`. Outside it, or
with your own `PDPP_CONNECTOR_ENVIRONMENT_POLICY`, name the variable in that
policy: see [what a connector may read](../docs/operator/connector-environment-policy.md).

Alternatively, place or symlink an alternative executable at
`packages/polyfill-connectors/.pdpp-tools/slackdump/slackdump`; that local
runtime directory is gitignored and is the default compose mount source.

For update and rollback procedures on a self-hosted Core node, use the
[Docker deployment guide](../deploy/docker/README.md#storage-and-upgrades).
For the locally built reference server, follow the
[reference server notes](../deploy/docker/README.md#a-reference-server-you-built-yourself).

The `.git` directory is excluded from the Docker build context, so the
reference image cannot derive a real revision at startup and falls back to
`pdpp-reference@<package-version>+unknown` in the
`PDPP-Reference-Revision` response header and the `GET /` discovery index.
Pass the running commit through the `PDPP_REFERENCE_REVISION` build arg so
production images publish a real revision. Use the full SHA, not an
abbreviated form — the `core`/`core-browser` targets' identity gate
(`deploy/docker/check-image-identity.sh`) requires a full 40- or
64-character hex value and rejects abbreviated SHAs as not shaped like a
real git object id; using the full SHA here too keeps every
`PDPP_REFERENCE_REVISION` invocation in this repo consistent, even though
this `reference` target itself carries no OCI revision label and is not
gated:

```bash
docker build \
  --build-arg PDPP_REFERENCE_REVISION="$(git rev-parse HEAD)" \
  --target reference \
  -t pdpp-reference:local .
```

The runtime continues to honor the `PDPP_REFERENCE_REVISION` env var, so the
revision can also be set or overridden at container start time.

Run the smoke validation:

```bash
pnpm docker:smoke
```

The smoke check builds the stack, verifies AS/RS metadata through the composed
browser origin, checks that public metadata does not leak Docker service names,
and confirms `/` redirects to `/owner/login` when owner auth is
configured.

Scheduler startup uses the same `reference-implementation/server/index.ts`
entrypoint in Docker as local long-lived startup. To smoke enabled schedule
execution in Compose, seed a connector and enabled `connector_schedules` row in
the mounted reference database, restart only the `reference` service, then
confirm a new `scheduler_run_history` row appears for that connector without
pressing Run now. Disabled or deleted rows should not add history after restart.

For Docker-based development with hot reload, run:

```bash
pnpm docker:dev
```

That overlays `docker-compose.dev.yml`, bind-mounts the repo into the
containers, runs the reference server with Node watch mode, and runs the web
app with Next dev. Dependency folders stay in Docker named volumes so host
installs and container installs do not trample each other.

Docker dev loads repo-root `.env.local` in the reference container so local
connector credentials such as `GITHUB_PERSONAL_ACCESS_TOKEN` are available to
controller-managed connector runs. Public-image and default Compose operation
do not load `.env.local`; use `.env.docker`, environment variables, or Docker
secrets there.

When accessing Docker dev through a LAN IP or reverse proxy, add the browser
hostnames to `PDPP_WEB_ALLOWED_DEV_ORIGINS` in `.env.docker`, for example:

```bash
PDPP_WEB_ALLOWED_DEV_ORIGINS=pdpp-dev.example.com,192.0.2.10
```

Reverse proxies must also forward WebSocket upgrade traffic for
`/_next/webpack-hmr`; otherwise the page loads but Next HMR cannot connect.

CI builds the Docker targets on pull requests without pushing images. On
`main`, semantic-release creates GitHub releases from Conventional Commits and
the same release workflow publishes the npm packages (`@pdpp/cli`,
`@pdpp/local-collector`, and `@pdpp/mcp-server`) plus stable GHCR tags for both Docker targets:
`${version}`, `${major}.${minor}`, `latest`, and `sha-*`. Maintainers should
make the first published GHCR packages public in GitHub's package settings if
the registry creates them private.

Maintainers can preview the next release calculation locally:

```bash
GITHUB_TOKEN=$(gh auth token) pnpm release:dry-run
```

The release path uses GitHub Actions credentials for GitHub releases and GHCR,
and npm trusted publishing for public packages. It must not bundle `.env.local`,
owner passwords, connector credentials, SQLite data, model cache files, or
browser profiles into images.

### Example third-party client app

A minimal example app illustrates the **current** thin reference
provider-connect flow end to end (register &rarr; PAR &rarr; owner approval
&rarr; token &rarr; RS query). It lives at
[`examples/third-party-app/`](examples/third-party-app/) and runs on its own
port (default `7674`) separate from the AS/RS:

```bash
pnpm --dir reference-implementation example-client
```

Defaults: `PORT=7674`, `AS_URL=http://localhost:7662`, `RS_URL=http://localhost:7663`.

The example uses the two-phase approval flow:

- the example calls `POST /consent/review`, inspects the exact approval artifact,
  and then calls `POST /consent/approve` with its revision
- when `PDPP_OWNER_PASSWORD` is set, the inline shortcut is refused by the
  reference server. The example links out to the hosted `/consent` page.

The example is a third-party client illustration - it is **not** a full
generic OAuth authorization-code redirect client. It has no PKCE, no
`/callback`, and no code exchange. It only exercises the endpoints the
reference currently advertises.

### PDPP client conformance

[Run the PDPP client checks](../docs/261201-pdpp-client-conformance.md) against
the DataConnect MCP executable using synthetic records and a local resource server.

## Published generated artifacts

The reference publishes generated machine-readable and human-readable contract
artifacts derived from `@pdpp/reference-contract`. These are treated as
versioned reference outputs, not throwaway build noise.

- `openapi/reference-public.openapi.json`
  - public PDPP JSON APIs only
- `openapi/reference-full.openapi.json`
  - public APIs plus reference-only `/_ref` operator surfaces
- `docs/generated/reference-routes.md`
  - generated route index for public APIs
- `docs/generated/reference-ref-routes.md`
  - generated route index for reference-only APIs
- `docs/generated/query-cookbook.md`
  - generated query and flow cookbook

Regenerate them with:

```bash
pnpm reference-contract:generate
```

## Relationship to the root PDPP specs

The root `spec-*.md` files remain normative for PDPP protocol semantics.

This package is the executable reference implementation:

- use the root specs to understand what PDPP means
- use this package to see what the current reference actually does
- use OpenSpec to understand project-level architecture and active implementation changes
