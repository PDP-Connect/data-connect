# Deploy a PDPP Core node on Railway

This runbook describes the selected Railway pushbutton shape for the
DataConnect server: one public Core app service, one durable Postgres
backend, with browser-backed connectors available in the deployed app.

This is operator documentation for someone running their own instance. The
Docker image at `ghcr.io/pdp-connect/data-connect/core` is the browser-capable
single-container artifact packaged for Railway.

The root `Dockerfile` builds the combined Core image. Its supervisor runs the
console on Railway's `$PORT` and the reference AS/RS on loopback. The console
proxies owner and protocol requests to the reference server. Separate console
and reference artifacts remain available for manual deployments.

## Pushbutton Railway template

The user-facing path is a published Railway Template with this button shape:

```md
[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template/pdpp-core-template-source?utm_medium=integration&utm_source=button&utm_campaign=pdpp-core)
```

After the deploy, attach a volume to the `core` service at `/var/lib/pdpp` before you
claim the server: the template does not add one yet, and without it the server refuses
to start after its first redeploy.

Published template code: `pdpp-core-template-source`. Do not present a
placeholder template URL as a live deploy button.

The published template uses:

| Service | Source | Public? | Purpose |
|---|---|---:|---|
| `core` | `ghcr.io/pdp-connect/data-connect/core:latest` (or a pinned `<version-tag>`) | yes | Console on Railway `$PORT`; reference AS/RS and browser connectors inside the same container. |
| `Postgres` | Railway plugin | no | Durable records, grants, runs, sessions, and tokens. |

`core:latest` is the moving public image path: it advances only when a
release becomes GitHub's Latest and always resolves to the same manifest as that release's version tag.
Name a concrete immutable release tag instead (for example `core:<version>`) when a
template revision must be reproducible. Manual diagnostic images use
`core:dispatch-sha-<rev>` and are separate from the release channel.

Whichever tag the template names, the GHCR package must be anonymously pullable
before the template is published:

```sh
pnpm run railway:ghcr-public --tag <version-tag>
```

## Topology

One public service, one private loopback AS/RS pair, one storage backend.

```
internet ──HTTPS──▶ core (public Railway app service)
                       ├─ console listens on Railway $PORT
                       ├─ AS listens on 127.0.0.1:7662
                       └─ RS listens on 127.0.0.1:7663
                            │
                            ▼
                         Postgres (Railway plugin)
```

Why this is the selected button shape: live Railway testing showed that a
separate private `reference` image service needs an explicit service `PORT` to
boot reliably, and Railway turns that `PORT` variable into a required deploy-page
prompt. The `core` image removes that prompt while preserving the
protocol shape: the public console still fronts the full protocol surface, and
the AS/RS listeners remain non-public loopback endpoints.

The older split-service artifacts (`console.env.example`, `reference.env.example`,
`railway.console.json`, `railway.reference.json`, and `reference.Dockerfile`)
remain available for manual operator experiments. They are not the selected
published-button path.

## Environment

Set these variables on the `core` service. Use
[`core.env.example`](./core.env.example) as the service-specific template and
[`env.example`](./env.example) as a consolidated reference.

```sh
PDPP_REFERENCE_ORIGIN=https://${{core.RAILWAY_PUBLIC_DOMAIN}}
PDPP_CREDENTIAL_ENCRYPTION_KEY=${{ secret(64) }}
PDPP_DATABASE_URL=${{Postgres.DATABASE_URL}}
```

`PDPP_OWNER_PASSWORD` is optional. Leave it unset to claim the install at
`/setup` with the one-time token in the Core deploy logs. Operators who
automate deployment can set it as a Railway secret; a configured value skips
the wizard.

For the optional Google Maps Data Portability source, create a Google OAuth
client and add `https://<your-domain>/_ref/provider-auth/callback` to it as the
callback URL. Google app details are entered in Settings, under Sign-in apps for
data sources.

These are OAuth app settings for the deployment, not owner account credentials.
Do not use a Gmail/Google app password for this source; Google Data Portability
requires OAuth scopes and a matching redirect URI.

Do not set `PORT`, `AS_PORT`, `RS_PORT`, `PDPP_AS_URL`, or `PDPP_RS_URL` as
Railway variables on the `core` service. Railway injects `PORT`; the image
supervisor owns the internal AS/RS ports and loopback proxy targets. Keeping
those constants out of Railway service variables is what prevents extra
pushbutton prompts.

Preflight the selected env locally before deploying:

```sh
node --import tsx scripts/check-railway-deploy-env.ts --core deploy/railway/core.env.example
```

The committed example passes without an owner password. The wizard creates the
first owner credential after deployment.

## Storage

The selected template uses Railway Postgres:

```sh
PDPP_DATABASE_URL=${{Postgres.DATABASE_URL}}
```

The runtime selects Postgres automatically when `PDPP_DATABASE_URL` is present
and bootstraps the schema idempotently at startup. No separate migrate step is
required for first boot.

SQLite on a mounted Railway volume is a manual fallback. If used, set
`PDPP_STORAGE_BACKEND=sqlite` and point `PDPP_DB_PATH` onto the mounted volume;
the unmounted default path is not durable across redeploys.

A SQLite store of more than 200,000 records builds its record lookups once at start-up, before the server
listens (about 45 s for 8 million records, per lookup). The reference service's health check therefore waits up to
10 minutes (`healthcheckTimeout` in `railway.reference.json`), and the console keeps showing "starting" for as long
as the supervisor's recorded start deadline, which grows with the database file.

### The separate reference image keeps the server's identity on a volume

The `reference` image (`reference.Dockerfile`) keeps the server's identity file,
`instance-identity.json`, in `PDPP_DATA_DIR` (`/var/lib/pdpp` unless you set it). Attached
desktops depend on that file, so it must sit on a volume: in the container's own folder it is lost
on every redeploy, and the server then refuses to start (see `deploy/server-identity.md`). The same
holds for the `core` image on Railway: attach a volume at `/var/lib/pdpp` to the `core` service too.

A Railway service takes one volume, so that one volume holds the identity file and, with
SQLite, the database:

- **Postgres (recommended for new installations):** attach a volume at `/var/lib/pdpp`. Existing SQLite-backed servers should keep their SQLite backend and database file; this version cannot move an installed server to Postgres.
- **SQLite:** attach the volume at `/var/lib/pdpp` and set
  `PDPP_DB_PATH=/var/lib/pdpp/pdpp.sqlite`. A service that already keeps its SQLite file on a
  volume at another path, such as `/data`, keeps that volume and sets `PDPP_DATA_DIR` to the
  same path (`PDPP_DATA_DIR=/data`).

**Upgrading a reference service that already exists.** Before this image the identity file was
in the container's own folder, `/app/data/instance-identity.json` (or under your `PDPP_DATA_DIR`,
if you had set one), and a redeploy made a new one. To keep attached desktops trusting the server,
take the file with you. It holds the server's private key: keep it private, and delete your
copy afterwards. Every path below is the configured data folder, `PDPP_DATA_DIR`.

1. Before changing anything, read the file out of the running service:
   `(umask 077; mkdir identity-backup && railway ssh -- sh -c 'base64 -w0 "${PDPP_DATA_DIR:-/app/data}/instance-identity.json"' > identity-backup/identity.b64)`
   The file holds the server's private key: whoever can read it can act as the server. The command
   makes a folder only you can open (mode 700) and writes the file inside it, readable only by you.
2. If the service uses SQLite, check where the database is. A database file outside the volume
   you are about to attach is lost with the old container: copy it onto the volume too
   (`PDPP_DB_PATH` names it).
3. Keep the new image from starting the server until the file is back. In the service settings set
   the start command to `sleep 86400`, attach the volume, set `PDPP_DATA_DIR` if the volume is not
   at `/var/lib/pdpp`, and deploy the new image. It runs, but the server does not, so nothing makes
   a new identity or records one in the database.
4. Put the identity file on the volume. One command checks the mount and writes the file, and writes
   nothing if the data folder is not a mounted volume:

   ```sh
   railway ssh -- sh -c 'set -e; d="${PDPP_DATA_DIR:-/var/lib/pdpp}"; grep -q " $d " /proc/mounts || { echo "$d is not a mounted volume; nothing written"; exit 1; }; f="$d/instance-identity.json"; base64 -d > "$f.tmp"; chmod 600 "$f.tmp"; grep -q private_key "$f.tmp"; mv "$f.tmp" "$f"; echo "restored $f"' < identity-backup/identity.b64
   ```

5. Remove the start command and redeploy. The server now starts with the old identity. Delete
   the `identity-backup` folder and the file in it.

The `railway` commands are not run by any test.

## Security posture

- With no `PDPP_OWNER_PASSWORD`, the public instance boots locked and prints a
  one-time setup token in the Core logs. Use it at `/setup` to choose the
  owner password; owner routes remain closed until the install is claimed.
  Setting `PDPP_OWNER_PASSWORD` explicitly is the scripted alternative and
  takes precedence over the setup wizard.
- `PDPP_CREDENTIAL_ENCRYPTION_KEY` is generated by the Railway template. It is
  the instance-level wrapping key for owner-captured static-secret connector
  credentials; it is not a per-connector source credential.
- Railway terminates HTTPS and forwards the protocol; owner-session and CSRF
  cookies are marked `Secure`.
- The bundled Core browser is full Patchright Chromium. Core starts a managed
  Xvfb display and defaults every local browser session to headed mode while
  preserving direct-CDP streaming and persistent profiles. Set
  `PDPP_BROWSER_HEADLESS=1` only for the advanced deployment-wide headless
  path. n.eko remains optional and headed when remote CDP is configured.

## First-live-test gate

Run local checks before requesting or publishing a live Railway template:

```sh
pnpm run railway:template:test
pnpm run railway:env-check:test
pnpm run railway:mcp-query-smoke:test
```

(pdpp's original gate also ran `pnpm docker:smoke`, a composed-origin metadata
smoke script. That script — `scripts/docker-smoke.sh` — was not part of this
deploy-tooling restoration and does not exist in this repo; port it separately
if this gate needs it.)

For a live source project or scratch template deploy:

1. Deploy `core` from `ghcr.io/pdp-connect/data-connect/core:latest` (or a pinned
   `<version-tag>`) and add Railway Postgres.
2. Set `PDPP_REFERENCE_ORIGIN` and `PDPP_DATABASE_URL` as above. Leave
   `PDPP_OWNER_PASSWORD` unset for the setup wizard, or set it for scripted
   deployments.
3. Generate a public domain for `core`.
4. Confirm `/.well-known/oauth-authorization-server` returns HTTP 200 at the
   public origin.
5. Confirm AS `issuer`, RS `resource`, and RS `authorization_servers[0]` all
   equal the public origin.
6. Open `/setup`, use the setup token from the Core logs, and choose an owner
   password. Confirm anonymous owner routes stay locked before the claim.
7. Set `OWNER_PASSWORD` in your shell to the password chosen in the wizard,
   then run the deterministic MCP smoke:

   ```sh
   node --import tsx scripts/railway-mcp-query-smoke.ts \
     --origin https://<core-domain> \
     --owner-password "$OWNER_PASSWORD"
   ```

8. Restart the `core` service, then rerun the smoke with `--no-seed` to prove
   stored records and owner login survive restart.

## Template publication

Use [`template.md`](./template.md) for the publication handoff. The button is
ready for user-facing placement after the 2026-06-06 live gate:

- `pnpm run railway:ghcr-public` passed against the tag current at that gate
  (`sha-6581820`, since superseded and no longer published).
- A source project with exactly `core` plus Postgres passes the live gate above.
- Railway generates and publishes the template.
- A fresh scratch project deployed from the published template passes the live
  smoke and restart smoke.

## Rollback and cleanup

- Back up before every update: in the **Backups** tab of the Postgres service and
  of every other service that has a volume, make a backup by hand, one right after the
  other and while no sync runs, so that they fit together. The records are in
  Postgres. The folder `/var/lib/pdpp` of the server holds its identity, browser
  profiles and installed connectors, so it needs a volume of its own to survive a
  redeploy. Check in the same tab that a schedule is on: depending on your plan and
  on the service, Railway starts with none
  ([Railway's page](https://docs.railway.com/volumes/backups)).
- To go back, do these steps in this order. An older version cannot safely use data that
  a newer one has opened ([why](../docker/README.md#storage-and-upgrades)), and the server
  must not run on the restored data before the command in step 3 has run.
  1. Stop the server: in the **Deployments** tab of `core`, remove the active deployment.
  2. Restore the backup of Postgres, click **Deploy**, and wait until Postgres runs again.
     Change nothing else before that: Railway deploys all waiting changes together.
  3. In the settings of `core`, set the image to the version the backups belong to,
     `ghcr.io/pdp-connect/data-connect/core:<prior-version>`, and set this **Pre-deploy
     Command**. Railway runs it before the server starts, and does not start the server if
     it fails:

     ```sh
     node --import tsx reference-implementation/scripts/mark-storage-restored.ts
     ```

     It tells the restored database that it was restored
     ([why](../docker/README.md#after-you-restore-a-backup)). Versions before 0.10.0 do not
     have this command: leave it out. It cannot reach a SQLite database on the volume.
  4. Restore the backup of the volume of `core`, and click **Deploy**. Do not use Rollback or
     Redeploy on an old deployment: both start the server with the settings of that time,
     without the command.
  5. The deploy log must show `storage epoch advanced for N connection(s)`, where `N` counts
     your accounts and computers. Then remove the Pre-deploy Command, so that it does not run
     again at the next deploy.
- Tear down by deleting the `core` service and Postgres plugin. Removing
  Postgres removes stored data.

## Cost note

The selected button runs one always-on application service plus a storage
backend on the operator's Railway account.

## Related

- [`scripts/railway-mcp-query-smoke.ts`](../../scripts/railway-mcp-query-smoke.ts)
- [`scripts/check-railway-deploy-env.ts`](../../scripts/check-railway-deploy-env.ts)
- [`scripts/check-railway-ghcr-public.ts`](../../scripts/check-railway-ghcr-public.ts)
