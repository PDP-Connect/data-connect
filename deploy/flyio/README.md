# Deploy a PDPP Core node on Fly.io

This runbook describes how an operator runs the DataConnect server as
a Core node on Fly.io: one public Core app, one durable Postgres database, owner
gating, and an authenticated query over public HTTPS.

This is operator documentation for someone running their own instance. The
DataConnect server is forkable and self-hostable; there is no hosted PDPP
service you sign up for.

Scope of this first slice:

- In scope: one public Core app, Fly Postgres, owner gating, an authenticated MCP
  query against a small hand-imported record set, and restart-survival proof.
- The public `core` image includes browser-backed collection and semantic
  retrieval with its model cache under `/var/lib/pdpp`, on the volume that both
  launch paths create. n.eko remains an optional separate headed/X11/WebRTC
  backend.

The bundled browser is full Patchright Chromium. Core starts managed Xvfb and
defaults every local browser session to headed mode while preserving direct-CDP
streaming and persistent profiles. Set `PDPP_BROWSER_HEADLESS=1` only for the
advanced deployment-wide headless/minimal path. n.eko remains optional and
headed when remote CDP is configured.

The root `Dockerfile` builds the combined Core image. Its supervisor runs the
console on Fly's public port 3000 and the reference AS/RS on loopback. The
console proxies owner and protocol requests to the reference server.

## Shareable Path

Fly.io does not provide a Railway-style published Template button for arbitrary
repos that can encode this deployment as a hosted one-click link. The selected
Fly-native path is a single `fly launch` command.

Account prerequisite: the Fly organization must have a payment method on file.
Trial organizations (no credit card) are refused at the final release step with
`failed to create release (status 422): This functionality is disabled for
trial organizations`, even though app creation, Postgres provisioning, and IP
allocation succeed. Add a card at the Fly billing dashboard before launching.

Two launch paths, and the difference matters:

- **Image-backed** (below) — Fly pulls the prebuilt public Core image from
  GHCR. Nothing is compiled; the deploy is fast and runs the same artifact the
  Docker and Railway paths run.
- **Source-build** (further down) — Fly builds the repository-root `Dockerfile`
  target `core` from the repository via [`fly.toml`](./fly.toml). Use it to deploy
  local modifications or an unreleased commit. It is slower and its result is
  whatever the source tree produces, not the published release.

Fast image-backed path, using the released public Core image:

```sh
APP="pdpp-core-$(openssl rand -hex 3)"

fly launch \
  --image ghcr.io/pdp-connect/data-connect/core:latest \
  --name "$APP" \
  --region iad \
  --internal-port 3000 \
  --volume pdpp_data:/var/lib/pdpp \
  --volume-initial-size 10 \
  --ha=false \
  --auto-stop off \
  --db \
  --env "PDPP_REFERENCE_ORIGIN=https://$APP.fly.dev" \
  --no-github-workflow \
  --no-object-storage \
  --no-redis \
  --now \
  --yes

printf 'Origin: https://%s.fly.dev\n' "$APP"
fly logs --app "$APP"
```

The server stores a source's password or token only when it has a key to seal it
with. Give it one now, and keep the file in a safe place: Fly never shows a
secret again, and without the key the stored sign-ins cannot be opened.

```sh
(umask 077; printf 'PDPP_CREDENTIAL_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)" > "$APP.env")
fly secrets import --app "$APP" < "$APP.env"
```

Setting the key restarts the server, and each start makes a new setup token. Use
the last `setupToken` in the Core logs at `https://$APP.fly.dev/setup`
and choose an owner password. For scripted deployments, set
`PDPP_OWNER_PASSWORD` as a Fly secret before launch; that explicit value skips
the wizard.

`:latest` moves only when a release succeeds and always resolves to the same
image as that release's version tag. To pin a deployment, substitute an
immutable release tag, `core:<version>`; the rollback command below takes
the same form. Manual diagnostic images use `core:dispatch-sha-<rev>` and are
not release-channel pins.

Source-build path from the public repository. This builds the `core` target
from source rather than pulling the published image:

```sh
APP="pdpp-core-$(openssl rand -hex 3)"

fly launch \
  --from https://github.com/PDP-Connect/data-connect \
  --config deploy/flyio/fly.toml \
  --name "$APP" \
  --region iad \
  --copy-config \
  --build-target core \
  --ha=false \
  --db \
  --env "PDPP_REFERENCE_ORIGIN=https://$APP.fly.dev" \
  --no-github-workflow \
  --no-object-storage \
  --no-redis \
  --now \
  --yes

printf 'Origin: https://%s.fly.dev\n' "$APP"
fly logs --app "$APP"
```

This is the honest Fly equivalent to the Railway button today: one command that
creates the app, provisions Postgres, and deploys the Core runtime. Then give the
server its key, as after the first path. Use the last setup token in `fly logs` to choose the owner password at `/setup`.

If `fly launch --from` cannot read the config path in your local flyctl version,
clone the repository and run the same command from the checkout without the
`--from` flag.

## Topology

One public app, one loopback AS/RS pair, one storage backend.

```
internet --HTTPS--> core (public Fly app)
                       |- console listens on Fly internal_port 3000
                       |- AS listens on 127.0.0.1:7662
                       `- RS listens on 127.0.0.1:7663
                            |
                            v
                         Postgres (created by fly launch --db)
```

Why this is the selected shape: live Railway testing already proved the
one-service Core image is the lowest-prompt, easiest-to-share shape for managed
platforms. Fly can run the same `core` Docker target directly. That
avoids a second private app, avoids `*.internal` wiring, and lets Fly's `--db`
provisioning provide the standard `DATABASE_URL` that the runtime accepts.

## Configuration

[`fly.toml`](./fly.toml) builds the repository-root `Dockerfile` target
`core` and exposes the console on port 3000. The reference AS/RS use internal
loopback ports 7662 and 7663.

Set or let `fly launch` set:

```sh
PDPP_REFERENCE_ORIGIN=https://<app-name>.fly.dev
DATABASE_URL=<created by fly launch --db>
```

`PDPP_CREDENTIAL_ENCRYPTION_KEY` is needed for sources with a password or token;
the launch steps above set it. Do not change it later.

`PDPP_OWNER_PASSWORD` is optional. Leave it unset to use the setup wizard, or
set it as a Fly secret for scripted deployment.

`PDPP_DATABASE_URL` is also accepted and takes precedence over `DATABASE_URL` if
you choose to attach Postgres manually:

```sh
fly postgres attach --app <app-name> <postgres-app> --variable-name PDPP_DATABASE_URL
```

### Count sign-in attempts per visitor

Fly adds two addresses to each request: the visitor's, then the address of your
app. Tell the server which addresses are the app's own, so it counts sign-in
attempts for each visitor and not for all of them together. List them, then set
them after `127.0.0.1,::1`:

```sh
fly ips list --app <app-name>
fly secrets set --app <app-name> \
  PDPP_TRUSTED_PROXIES="127.0.0.1,::1,<the IPv4 address>,<the IPv6 address>"
```

Set it again when the app gets another address. This follows
[Fly's description of the header](https://docs.fly.io/networking/request-headers);
it has not been tried on a running Fly app.

Do not set `PORT`, `AS_PORT`, `RS_PORT`, `PDPP_AS_URL`, or `PDPP_RS_URL` on the
Fly app. The `core` image owns those values internally.

Preflight a local env file before a live deploy:

```sh
node --import tsx scripts/check-flyio-deploy-env.ts --core deploy/flyio/core.env.example
```

The committed example intentionally fails until the app origin and database
URL are filled. An owner password is optional.

## Verification

Run the `pnpm` command below from a clone of this repository, after `pnpm install`.

After completing `/setup`, set `OWNER_PASSWORD` in your shell to the password
chosen in the wizard, then run:

```sh
ORIGIN="https://$APP.fly.dev"

curl -fsS "$ORIGIN/.well-known/oauth-authorization-server" | jq .
curl -sI "$ORIGIN/" | grep -i '^location'   # must name /owner/login

pnpm run railway:mcp-query-smoke \
  --origin "$ORIGIN" \
  --owner-password "$OWNER_PASSWORD"
```

The `railway:mcp-query-smoke` script name is historical; the harness is
platform-neutral and works against any composed PDPP origin.

Restart-survival proof:

```sh
fly apps restart "$APP"
pnpm run railway:mcp-query-smoke \
  --origin "$ORIGIN" \
  --owner-password "$OWNER_PASSWORD" \
  --no-seed
```

## Storage

The selected path uses Fly Postgres via `fly launch --db`. The runtime selects
Postgres automatically when `PDPP_DATABASE_URL` or `DATABASE_URL` is present and
bootstraps the schema idempotently at startup.

Fly Postgres is a Fly app running Postgres. The operator is responsible for
backups, failover posture, and version upgrades. For a Core query test this is
acceptable; for production use, evaluate the current Fly Managed Postgres option
or an external managed Postgres provider.

### The volume at `/var/lib/pdpp`

Postgres holds the records. The volume `pdpp_data` holds the files the server
needs beside them: its identity (`instance-identity.json`), browser profiles and
installed connectors. Back up both together, and keep the file with
`PDPP_CREDENTIAL_ENCRYPTION_KEY` beside the backup: without that key nobody can
open the stored sign-ins.

**Back up before every update.** Stop the server, so that both copies are from
the same moment, then take a snapshot of its volume and of the one your Postgres
app uses:

```sh
fly machine list --app "$APP"
fly machine stop <machine-id> --app "$APP"
fly volumes list --app "$APP"
fly volumes list --app <postgres-app>
fly volumes snapshots create <volume-id>   # once for each of the two volumes
fly volumes snapshots list <volume-id>     # wait until both are finished, not only listed
```

The update starts the server again; without one, use `fly machine start`. Fly also
takes a snapshot of every volume each day and keeps it for five days unless you
change that ([Fly's page](https://docs.fly.io/volumes/snapshots)). If your database is a Managed
Postgres or runs elsewhere, use that provider's backup instead. Snapshots stay with
Fly: for a copy of your own, save a `pg_dump` and the folder as well.

Run one machine. A Fly volume belongs to one machine, so a second one would
start with an empty folder and refuse to run (see
[`server-identity.md`](../server-identity.md)). The machine also stays on
without visitors, because syncs run on a schedule.

Give the machine 2 GB of memory. With 512 MB the server runs out of memory at the
first sign-in, and 1 GB leaves nothing to spare once a data source opens a browser.
An app that was launched with less gets it with
`fly scale memory 2048 --app "$APP"`; change `memory` in your own `fly.toml` too, or
the next deploy sets the old size again.

**An app launched without the volume** loses these files at its next deploy.
Give it one before you deploy again:

```sh
fly scale count 1 --app "$APP"
fly volumes create pdpp_data --app "$APP" --region <the machine's region> --size 10
```

Add the `[mounts]` section of [`fly.toml`](./fly.toml) to your own `fly.toml`,
set `auto_stop_machines = "off"`, and deploy. The volume is empty, so the server
refuses to start once and the log names the fingerprint the database expects.
[Accept the new identity](../server-identity.md#accepting-a-new-identity-on-purpose)
with `fly secrets set`. Then attach your desktops again, and sign in again to the
sources that run in the server's browser. Your records stay in Postgres.

The Fly commands on this page are not run by any test.

## Rollback and Teardown

Rollback: an older version cannot safely use data that a newer one has opened
([why](../docker/README.md#storage-and-upgrades)), so deploying the prior image
alone is not enough. Do the steps in this order, so that the server does not run on
the restored data before step 3 is done:

1. Stop the server, and leave it stopped:

   ```sh
   fly machine list --app "$APP"
   fly machine stop <machine-id> --app "$APP"
   ```

2. Restore the snapshots you took before the update, Postgres and `pdpp_data`, into new
   volumes ([Fly's page](https://docs.fly.io/volumes/snapshots)). If the restored
   Postgres is a new app, set its address in `DATABASE_URL`, or in `PDPP_DATABASE_URL` if
   you use that name, with `fly secrets set --stage`, which does not restart the server.
3. Set the version they belong to, and tell the restored database that it was restored
   ([why](../docker/README.md#after-you-restore-a-backup)). This runs on a machine of its
   own, which Fly removes afterwards:

   ```sh
   IMAGE=ghcr.io/pdp-connect/data-connect/core:<prior-version>
   fly machine run "$IMAGE" --app "$APP" --rm --restart no --vm-memory 2048 -- \
     sh -c 'PDPP_DATABASE_URL="${PDPP_DATABASE_URL:-$DATABASE_URL}" exec node --import tsx reference-implementation/scripts/mark-storage-restored.ts'
   fly logs --app "$APP" --no-tail
   ```

   Continue only if the log shows `storage epoch advanced for N connection(s)`, where `N`
   counts your accounts and computers. Versions before 0.10.0 do not have this command:
   leave the step out.
4. Deploy that version. This starts the server:

   ```sh
   fly deploy --config deploy/flyio/fly.toml --app "$APP" --image "$IMAGE"
   ```

Teardown:

```sh
fly apps destroy "$APP"
fly postgres list
fly postgres destroy <postgres-app>
```

Destroying the app deletes its volume, and destroying Postgres deletes the
records. Back up both first if the node contains data you need to keep.

## Related

- [`scripts/check-flyio-deploy-env.ts`](../../scripts/check-flyio-deploy-env.ts)
- [`scripts/railway-mcp-query-smoke.ts`](../../scripts/railway-mcp-query-smoke.ts)
