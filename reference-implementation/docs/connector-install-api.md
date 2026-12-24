# Connector-install owner API

All endpoints require the existing owner bearer-token middleware. The
`connector_id` field is the safe operational connector key, for example
`github`; it is not the URI-shaped manifest `connector_id`.

`GET /v1/owner/connector-install/catalog` returns:

```json
{
  "object": "connector_install_catalog",
  "data": [{
    "catalog_connector_id": "https://registry.pdpp.dev/connectors/github",
    "connector_id": "github",
    "connector_key": "github",
    "digest": "sha256:<64 lowercase hex characters>",
    "version": "1.0.0",
    "latest": true,
    "tier": "supported",
    "bindings": {},
    "setup_modality": "provider_authorization",
    "display_name": "GitHub"
  }]
}
```

Catalog data is the signed discovery result projected to one row per published
version. `catalog_connector_id`, `display_name`, `published_at`, `tier`,
and `setup_modality` are omitted when unavailable. Install accepts only a
digest that is present in this result.

The server serves its verified in-memory catalog for `PDPP_CONNECTOR_CATALOG_TTL_MS`
(default 5 minutes) without contacting the registry. Reads within this window keep
its original `fresh` and `fetched_at` values. Concurrent refreshes share one fetch.

The response also carries `fresh` (boolean) and, when known, `fetched_at`
(ISO time). If the registry cannot be reached after the cache window, the server
serves the last verified catalog kept on this computer with `fresh: false` and
its original `fetched_at`. With a kept list, a refresh waits at most 12 seconds;
after a reach failure, reads serve the kept list at once for 60 seconds.
With no kept list, the route answers 503 `registry_unreachable`.
A refresh that a download check stopped (`connector_download_…`, see below) falls back the same way,
and the kept list then carries that code as `refused`. With no kept list, the route answers 502 with the code.

Verification failures, including signature, shape and rollback failures, are errors.
They never fall back to a kept or cached list and clear the in-memory copy, even
when a refresh fails inside the cache window. A reach failure does not clear it.
A kept list never lowers the rollback high-water mark.
Install, update and manifest resolution always refresh or join a refresh already
in flight, and never act on a list with `fresh: false`. The joined fetch may have
started before the request. Install and update answer 503 `registry_unreachable`
when the registry cannot be reached.

Downloads use HTTPS only and connect only to public addresses, redirects included
(PDPP Core section 5). A download that would do otherwise installs nothing and
answers 502 with a message that says what was refused. The code is
`connector_download_address_refused` when the registry's own name points to an address that is
not public, `connector_download_proxy_sign_in` when a proxy needs a sign-in, and
`connector_download_refused` otherwise.
A proxy switched on with `NODE_USE_ENV_PROXY` is asked for the checked address; a
proxy that needs a sign-in cannot be used.

`GET /v1/owner/connector-install/status` returns:

```json
{
  "object": "connector_install_status",
  "data": [{
    "activation_state": "active",
    "connector_id": "github",
    "digest": "sha256:<64 lowercase hex characters>",
    "config_digest": "sha256:<64 lowercase hex characters>",
    "version": "1.0.0",
    "tier": "supported",
    "bindings": {},
    "registry": "ghcr.io",
    "repository": "pdp-connect/connector/github",
    "activated_at": "2026-09-16T00:00:00.000Z",
    "manifest_sha256": "sha256:<64 lowercase hex characters>",
    "entrypoint_sha256": "sha256:<64 lowercase hex characters>",
    "provenance_sha256": "sha256:<64 lowercase hex characters>"
  }]
}
```

`POST /v1/owner/connector-install/install` accepts
`{ "connector_id": "github", "digest": "sha256:..." }` and returns one status
record with HTTP 201. This is the owner API for installing an explicit pinned
release, including historical releases. The Add page sends the same request to
`POST /v1/owner/connector-install/install-for-add`. That operation checks the
fresh verified catalog and accepts the requested digest only if it is the
current latest supported or preview release. A superseded digest returns HTTP
409 with `connector_add_release_changed`. A release the Add page cannot offer
returns HTTP 409 with `connector_add_not_offered`.

`POST /v1/owner/connector-install/update` accepts
`{ "connector_id": "github" }` and activates the signed catalog row marked
`latest`.
If the connector's held source identity refuses the new release, the route
answers HTTP 409. The code is `connector_source_identity_refused` when the
connector still retains the identity the server projected for it before
sources had published identities, and no verified move applies. It is
`connector_source_identity_collision` for every other identity refusal: the
retained identity is a current one that differs from the release's, another
current connector holds the same identity, or a handle or webhook record
already exists under the new identity. Either way the
registration rolls back, the previous install stays active, and a retry
returns the same refusal.

Install, update and uninstall run one at a time per data directory, guarded by
an OS file lock on `<data dir>/.connector-install.lock.db` (an exclusive SQLite
transaction: fcntl on Linux and macOS, LockFileEx on Windows). A second request
fails with "Another connector installation is in progress." and names the
holder's pid from `.connector-install.lock.owner`. The OS releases the lock when
the holder process ends, so a crashed or restarted server never leaves a lock
behind, even when the new process has the same pid (normal in a container). An
older build locked by creating `.connector-install.lock/`. While that directory
exists, installs stay busy, unless its owner pid is not this server's pid and
does not exist in this PID namespace, or it has no owner record after 60
seconds. The server never removes
it; if no older server uses the data directory, remove it by hand. An install
or update that passes `PDPP_CONNECTOR_INSTALL_TIMEOUT_MS` (default 5 minutes)
fails with `connector_install_timeout`. If the deadline passes while the install
still waits for the connector's lifecycle lock, the wait ends and the lock is
released. If it passes before manifest registration starts, the install is
rolled back. If it passes during registration, the install completes late and
stays installed. This keeps the active artifact and the registered manifest in
agreement. Once the work has started, the lock stays held until the work stops.
On SQLite, each connector's lifecycle lock is an OS file lock of the same kind
in `<database file>.lifecycle-locks/`, so it is shared by exactly the processes
that share the database. The holder also writes a `connector_lifecycle_locks`
row. An existing row from an older build, which locks by that row alone, keeps
the lock busy while its pid is alive in this PID namespace and is not this
server's pid; it is never deleted.

Run one server per data directory, and stop the old version before you start a
new one. The locks above exclude a concurrent older build only where it can
see that build: a live owner pid in this PID namespace.

The response comes once the artifact is activated and the manifest is
registered. In the same transaction as the manifest, the server queues the
derived repair for every connection of the connector:

- `record_derived_repair_pending`: one row per stream of the new manifest, to
  re-derive `cursor_value`, `primary_key_text` and `semantic_time`. On
  Postgres, `after_record_key` is the resume cursor.
- `search_index_dirty`: one scope per stream that the old or the new manifest
  indexes. A stream that lost its search fields thus has its stale index
  removed.

After the response and outside the lock, the server works through both
queues. Each statement covers a bounded chunk. Record-column and semantic
chunks shrink when a statement nears or passes the bulk `statement_timeout`
(`PDPP_POSTGRES_BULK_STATEMENT_TIMEOUT_MS`, default 15 s). Committed chunks
stay. If the server stops midway, the queues keep the rest and the maintenance
sweep resumes them; the semantic index embeds only pairs that are still
missing. A failure is recorded on its row (`last_error`, `attempts`, backoff)
and does not roll back the activation. Progress is visible in those two tables
and in `semantic_search_backfill_progress`.

Artifact identity is `digest`; version is display metadata. Package activation
is separate from connection setup and never changes
`connector_instances.source_binding_json`. Filesystem roots and internal
manifest bytes are not exposed by this API.

The server accepts only GHCR
`pdp-connect/connector/<connector_key>` artifacts and the exact
`publish-polyfill-connectors.yml@refs/heads/main` Sigstore identity. The RI
transport rejects config and profile responses above 1 MiB before activation.
The pinned core still needs a native config/profile-size option and oracle so
the bound is owned and proven at the shared installer boundary; the RI wrapper
is a temporary fail-closed guard for this lane.
