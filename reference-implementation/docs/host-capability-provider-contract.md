# Host capability provider contract

## Browser surface

The reference implementation can lease a browser from a host agent on the same machine. Enable this mode with:

```text
PDPP_BROWSER_SURFACE_MODE=host
PDPP_BROWSER_SURFACE_HOST_ENDPOINT=http://127.0.0.1:<port>
PDPP_BROWSER_SURFACE_HOST_TOKEN=<shared-secret>
```

`PDPP_BROWSER_HEADLESS=1` sets `headless: true`; any other value sets `false`. If `PDPP_NEKO_MANAGED_CONNECTORS` is set, it remains the managed connector list. Otherwise host mode manages the generated browser-bound connector set. The surface cap defaults to 2 and can be overridden with `PDPP_NEKO_SURFACE_CAP`.

### Acquire

Before a browser connector is spawned, RI sends:

```http
POST <endpoint>/browser-surface/leases
Authorization: Bearer <shared-secret>
Content-Type: application/json
```

```json
{"run_id":"run-123","connector_id":"chase","connection_id":"cin_abc","headless":false}
```

`connector_id` is the canonical connector key. `connection_id` is the RI connection the run collects for; it is required, and the host keeps one persistent browser profile per `(connector_id, connection_id)`, so two accounts of one connector never share a session and may hold leases at the same time. The same connection cannot hold two leases. RI refuses to acquire a lease that has no connection (`host_browser_surface_missing_lease_context`). The host leaves older connector-wide profiles in place and ignores a legacy `migrate_connector_profile` field. A connection without its own saved profile starts with a fresh one.

The agent returns HTTP 2xx with:

```json
{"surface_id":"host-surface-7","cdp_url":"http://127.0.0.1:9222"}
```

`cdp_url` must be an HTTP(S) CDP endpoint accepted by RI's existing readiness probe. RI uses that URL for `/json/version`, `/json/list`, window settle, and the semantic CDP check. Host mode does not launch Chrome.

### Private display

A host on Linux can start the browser on a display that nobody sees. Before a run that no person started (priority `background`), RI on Linux asks:

```http
GET <endpoint>/browser-surface/capabilities
Authorization: Bearer <shared-secret>
```

```json
{"protocol_version":1,"private_display":true}
```

Only this answer counts as a yes. For any other answer, or none, RI sends no acquire request and the run fails with `private_display_unavailable`. After a yes, the acquire body also has `"private_display": true` and `"headless": false`. The host then starts Xvfb, waits until it is ready, and starts the browser on it. If the display cannot start, the host answers with the error `private_display_unavailable` and starts no browser. It must never use the person's own display instead.

A run that a person starts, a sign-in, every run on another platform, and every run with `PDPP_BROWSER_HEADLESS=1` do not ask and do not send the field.

### Lifetime and release

The returned lease belongs to one `run_id`. RI keeps the agent's `surface_id` as opaque host state. On run cleanup, readiness failure, capacity reclaim, or when an unleased surface passes the idle TTL (`PDPP_NEKO_IDLE_TTL_MS`), RI sends:

```http
DELETE <endpoint>/browser-surface/leases/<surface_id>
Authorization: Bearer <shared-secret>
```

The host agent owns the browser process and is responsible for killing it when this DELETE succeeds. RI owns only its run lease and never kills the browser directly. The DELETE should be idempotent so cleanup can safely retry. RI treats `404` as already released.

### Profile reset

After an owner delete or revoke commits, RI removes that connection's saved session:

```http
DELETE <endpoint>/browser-surface/profiles/<connector_id>/<connection_id>
Authorization: Bearer <shared-secret>
```

The host answers 204 when a profile was removed, 404 when none existed, and 409 while that connection holds a live lease. It removes only this connection's profile. Older callers can still send the `legacy=remove` query parameter. The host treats it as a connection-only reset and leaves any connector-wide profile in place.

### Error codes

- `host_browser_surface_missing_lease_context`: RI could not bind a run to the lease.
- `host_browser_surface_invalid_config`: the host endpoint or bearer token is invalid.
- `host_browser_surface_unreachable`: the endpoint could not be reached.
- `host_browser_surface_timeout`: the endpoint exceeded RI's request budget.
- `host_browser_surface_http_error`: the endpoint returned non-2xx.
- `host_browser_surface_malformed_response`: the response lacked a valid `surface_id` or HTTP(S) `cdp_url`.
- `host_browser_surface_private_display_unavailable`: the host cannot give the browser a private display. The run records the reason `private_display_unavailable`, and the source waits for the person.
- `surface_start_failed`: the lease-manager admission reason when host acquisition fails; the connector child is not spawned.
- Existing CDP readiness codes classify failures after acquisition (`browser_surface_not_ready`, `browser_surface_cdp_unreachable`, or `browser_surface_cdp_disconnected`).
