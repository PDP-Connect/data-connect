# Deploy a PDPP Core node with Docker

Two paths, by intent:

- **Quickstart** — one `docker run`, SQLite on a named volume, running on a
  laptop in under a minute. Start here.
- **Production** — the same one-service Core Compose stack with Postgres +
  pgvector for a node you intend to keep.

Both use the root `Dockerfile` `core` target. That target builds the same
bundled Core runtime as the Railway button and the Fly.io launch path: the
operator console listens on container port `3000`, and the Authorization
Server and Resource Server listen on loopback inside the container. The
published image is `ghcr.io/pdp-connect/data-connect/core:*`; it bundles
Patchright/Chromium, enables semantic search downloads, and persists runtime
state under `/var/lib/pdpp`.

The repository also still has `deploy/docker/Dockerfile`. Its `core` stage is
only `FROM reference-browser AS core`, so that path remains AS/RS-only and
does not build the bundled console + AS/RS Core runtime. Use the root
`Dockerfile --target core` for bundled Core images and for the OCI/runtime
identity contract described below.

## Building from `main` (or any commit) with a real identity

A candidate image built from a specific commit should carry that commit's
exact git SHA as its runtime identity (`PDPP_REFERENCE_REVISION`, the env var
the acceptance receipt reads). Build with:

```sh
docker build --target core \
  --build-arg PDPP_REFERENCE_REVISION="$(git rev-parse HEAD)" \
  -t data-connect-core:candidate .
```

An ordinary local root `docker build --target core .`
with no `PDPP_REFERENCE_REVISION` is still valid: the runtime revision
defaults to the honest value `unknown` rather than a fabricated SHA. That
build is for local development only and must never be treated as
attributable to a commit.

The root `Dockerfile` `core` target also stamps
`org.opencontainers.image.revision` from `PDPP_BUILD_REVISION`, defaulting it
to the same value as `PDPP_REFERENCE_REVISION`, and fails the build if the two
identities diverge. For release or production builds, pass the full commit SHA
and the OCI metadata together:

```sh
docker build --target core \
  --build-arg PDPP_REFERENCE_REVISION="$(git rev-parse HEAD)" \
  --build-arg PDPP_BUILD_SOURCE="https://github.com/PDP-Connect/data-connect" \
  --build-arg PDPP_BUILD_CREATED="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --build-arg PDPP_BUILD_DIRTY="$(git diff --quiet && git diff --cached --quiet && echo 0 || echo 1)" \
  --build-arg PDPP_BUILD_COMPOSITION=core \
  -t data-connect-core:candidate .
```

## Quickstart

The commands below use `core:latest`, the newest stable release. To pin one
release instead, name its version tag, for example `core:0.10.0`.

```sh
docker run -d --name pdpp --restart unless-stopped \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \
  -p 127.0.0.1:7662:3000 \
  -e PDPP_BIND_HOST=127.0.0.1 \
  -e PDPP_REFERENCE_ORIGIN=http://localhost:7662 \
  -e PDPP_TRUSTED_HOSTS=localhost,127.0.0.1 \
  -v pdpp_data:/var/lib/pdpp \
  ghcr.io/pdp-connect/data-connect/core:latest && docker logs -f pdpp
```

The command keeps the container running in the background and follows its logs
so the first-boot setup token is visible immediately. The port flag publishes
the Core container's console port, host `127.0.0.1:7662` to container `3000`;
the AS/RS ports are internal loopback listeners in this image. Press `Ctrl-C`
to stop following the logs; it does not stop the container. On first boot with
no `PDPP_OWNER_PASSWORD`, the reference server creates a one-time setup token
and serves the claim wizard at `/setup`. Find the `setupToken` field in the
reference server's startup logs.

Open `http://localhost:7662/setup`, enter the setup token, and choose the
owner password. Records, browser profiles, connector artifacts, and the
generated credential encryption key live on the `pdpp_data` volume; restarts
and container replacements keep them. Prefer scripted setup? Add
`-e PDPP_OWNER_PASSWORD=...` when you create the container. Keep that setting
in your deployment configuration for future replacements; an environment value
skips the setup wizard.

The first request can arrive while the reference services are still warming up.
PDPP shows a startup page and retries automatically; wait for the dashboard
instead of restarting the container. If the page remains unavailable after the
container reports that the reference services are ready, inspect the recent
logs with `docker logs --tail=200 pdpp`.

The quickstart serves plain HTTP on localhost. That is fine on your own
machine; do not port-forward it to the internet as-is. For a public node, put
an HTTPS reverse proxy in front and recreate the container with both of these,
or use the production path below:

```sh
-e PDPP_REFERENCE_ORIGIN=https://your-domain
-e PDPP_TRUSTED_HOSTS=localhost,127.0.0.1,your-domain
```

The first makes the advertised OAuth metadata match the real origin. Without
the second, every page answers "Host not allowed". See
[Reverse proxy](#reverse-proxy) for what the proxy must send.

### Use a tunnel for remote MCP access

Keep the Docker port bound to host loopback and point the tunnel at
`http://127.0.0.1:7662`. Set the tunnel's public hostname as the advertised
origin and allow it as a trusted host when you start Core:

```sh
export TUNNEL_HOST=your-subdomain.example-tunnel.com
docker run -d --name pdpp --restart unless-stopped \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \
  -p 127.0.0.1:7662:3000 \
  -e PDPP_BIND_HOST=127.0.0.1 \
  -e PDPP_REFERENCE_ORIGIN="https://${TUNNEL_HOST}" \
  -e PDPP_TRUSTED_HOSTS="localhost,127.0.0.1,${TUNNEL_HOST}" \
  -v pdpp_data:/var/lib/pdpp \
  ghcr.io/pdp-connect/data-connect/core:latest
```

If the container already exists, recreate it with the same volume and updated
environment. The tunnel needs to forward the public hostname to the local
address above; do not publish the container port directly.

Keep `PDPP_BIND_HOST=127.0.0.1` behind a tunnel or proxy too. It applies inside
the container, where only the console is published. With `0.0.0.0` the server
ignores the HTTPS address the console passes on, and its sign-in cookies are not
marked `Secure`.

## Production

[`docker-compose.yml`](./docker-compose.yml) runs one Core application service
plus Postgres with pgvector. No repository clone required:

Download the Compose file, example configuration, and secret helper into an empty directory. OpenSSL and Docker Compose are required.

```sh
mkdir pdpp && cd pdpp
for file in docker-compose.yml .env.example generate-secrets.sh; do
  curl -fsSLO "https://raw.githubusercontent.com/PDP-Connect/data-connect/main/deploy/docker/$file"
done
umask 077
cp .env.example .env
bash generate-secrets.sh --write .env
docker compose --env-file .env pull
docker compose --env-file .env up -d
```

The helper fills the credential encryption key and Postgres password without printing their values. It preserves any value already set. Both values are used by `docker-compose.yml`; the credential encryption key is required for Core to boot. The Postgres password otherwise defaults to `pdpp`, so generate it before starting a production node. Keep `.env` with your backups and out of version control.

Leave `PDPP_OWNER_PASSWORD` empty to claim the node at `http://localhost:7662/setup` with the one-time setup token from `docker compose --env-file .env logs core`. Set an owner password in `.env` before starting if you manage that secret separately. A nonempty value bypasses the setup wizard.

For a local port other than 7662, set `PDPP_WEB_PORT` and `PDPP_REFERENCE_ORIGIN` to the same host port in `.env`. The optional variables in `.env.example` are all read by this Compose file. For public access, configure HTTPS and the trusted host as described below.

For a public tunnel or reverse proxy, set `PDPP_REFERENCE_ORIGIN` to its HTTPS
origin and add its hostname to `PDPP_TRUSTED_HOSTS`. Keep
`localhost,127.0.0.1` in the list for the Core service's internal requests.

Compose publishes the port on every network interface of the machine. When the
proxy or tunnel runs on the same machine, set `PDPP_WEB_PORT=127.0.0.1:7662` so
that nothing else can reach the plain-HTTP port.

To enable the API-backed Google Maps Data Portability source, create a Google
OAuth client for your PDPP origin and add the callback URL to Google exactly as
shown:

```sh
GOOGLE_DATAPORTABILITY_CLIENT_ID=...
GOOGLE_DATAPORTABILITY_CLIENT_SECRET=...
GOOGLE_DATAPORTABILITY_REDIRECT_URI=https://pdpp.example.com/_ref/provider-auth/callback
# Optional: comma-separated documented Maps resource groups; blank = connector default.
GOOGLE_DATAPORTABILITY_RESOURCE_GROUPS=
```

These are deployment-level OAuth app settings. They are not per-account Google
credentials, and a Gmail/Google app password cannot authorize the Google Data
Portability API.

**Browser-backed connectors:** the `core` image includes full Patchright
Chromium and Xvfb. Core defaults every local browser session to headed mode
under the managed virtual display while preserving per-connector persistent
profiles and direct-CDP streaming. Set `PDPP_BROWSER_HEADLESS=1` only for the
advanced deployment-wide headless/minimal path. n.eko remains optional and
headed: when configured, the runtime attaches to its remote CDP browser.
`reference` and `reference-browser` remain split-runtime compatibility images.

**The `reference` and `reference-browser` images keep the server's identity on a volume.** The server's identity file,
`instance-identity.json`, lives in `PDPP_DATA_DIR` (`/var/lib/pdpp`). Attached desktops depend on
it, so it must sit on a volume: in the container's own folder it is new for every
new container. The image's `VOLUME` line alone makes an anonymous volume, which is gone when the
container is recreated. Mount a named one:

```bash
docker run -v pdpp-data:/var/lib/pdpp ghcr.io/pdp-connect/data-connect/reference:main
```

The compose files in this repository already do this (`pdpp-data:/var/lib/pdpp`). A SQLite database
belongs on a kept volume too: `PDPP_DB_PATH=/var/lib/pdpp/pdpp.sqlite`, or the compose default
(`/root/.pdpp/pdpp.sqlite`), which is on its own named volume, `pdpp-home`.

**Upgrading a container that already exists.** Before this image the identity file was in the
container's own folder, `/app/data/instance-identity.json`, and a new container made a new one. To
keep attached desktops trusting the server, copy the file onto the volume before you remove the
old container. It holds the server's private key: keep it private. Removing a container also removes
anything it kept in its own writable layer, so check the database first.

Run the steps in order in one `bash` session you can afford to lose (start it with `bash`), and stop
at the first error. The steps assume nobody else changes these containers or volumes while you work:
no other command, script or Compose project creating, removing or writing to the volume or the old
container. The only thing they delete is a volume that step 2 itself created and then failed to fill.
The old container and the `backup` and `backup-scan` folders stay until you remove them yourself, at the end of step 3.

1. Find where the old container keeps its database, and whether that place is kept:

   ```bash
   OLD=<old-container>
   docker exec "$OLD" printenv PDPP_DATABASE_URL PDPP_DB_PATH DB_PATH
   docker inspect -f '{{range .Mounts}}{{.Destination}}{{"\n"}}{{end}}' "$OLD"
   ```

   - `PDPP_DATABASE_URL` is set: the database is Postgres, outside the container. Go to step 2.
   - `PDPP_DB_PATH` (or `DB_PATH`) is inside one of the listed mount destinations: it is kept. Go to
     step 2 and keep that setting on the new container.
   - Neither variable is set: the server used a memory database, and there is nothing to keep.
   - Otherwise the SQLite file sits in the container's own layer. Stop the container so the file is
     complete and copy it out, with its `-wal` and `-shm` files if they exist. The file keeps its own
     name, whatever it is; the new container must be pointed at that same name (step 3):

     ```bash
     set -euo pipefail
     DB=<the PDPP_DB_PATH value, for example /app/data/pdpp.sqlite>
     export NAME="$(basename "$DB")"
     docker stop "$OLD"
     mkdir backup backup-scan
     # Copy the database's whole folder in one step. A file the container does not have is then simply
     # missing from the copy, while a copy that fails stops this script. A single "docker cp" of a -wal
     # file cannot tell those two apart, and a database copied without its -wal file loses its newest data.
     docker cp "$OLD:$(dirname "$DB")/." backup-scan
     [ -f "backup-scan/$NAME" ] || { echo "$NAME is not in the container's folder; nothing was backed up"; exit 1; }
     for ext in "" -wal -shm; do
       if [ -e "backup-scan/$NAME$ext" ]; then
         cp -p "backup-scan/$NAME$ext" "backup/$NAME$ext"
       else
         echo "no $NAME$ext in the container (normal for -wal and -shm after a clean stop)"
       fi
     done
     ```

     The `backup-scan` folder is a scratch copy of the whole folder. Only the files you listed go on to
     step 2. If the old container still has a `-wal` file, the backup now has it, and step 2 checks the
     copy on the volume against it.

2. Copy the identity file, and the database backup if you made one, onto the named volume, then open
   the copy and compare it with the backup:

   ```bash
   set -euo pipefail
   IMAGE=ghcr.io/pdp-connect/data-connect/reference:main
   VOLUME=pdpp-data
   # Write only to a volume this step creates: a volume of that name that already exists may hold another
   # server's identity or database, and putting a copy beside it would pair the wrong files.
   if docker volume inspect "$VOLUME" >/dev/null 2>&1; then
     echo "The volume $VOLUME already exists, so nothing was written. Set VOLUME to another name here and use that name in step 3, or, if you know it holds nothing you need, remove it yourself and run this step again."
     exit 1
   fi
   # A private folder made for this run (mode 0700), so the identity file never lands in the folder you
   # are in and nothing that is already there can be overwritten. Only this folder is shared with the copy.
   STAGE="$(mktemp -d)"
   drop_stage() { rm -f "$STAGE/instance-identity.json"; rmdir "$STAGE" 2>/dev/null || true; }
   trap drop_stage EXIT
   docker cp "$OLD:/app/data/instance-identity.json" "$STAGE/instance-identity.json"
   # Mark the volume with an id made here, so that what is removed on a failure is only this volume.
   MARK="pdpp-migration-$(date +%s)-$$-$RANDOM"
   docker volume create --label "pdpp-migration=$MARK" "$VOLUME"
   label_of() { docker volume inspect -f '{{index .Labels "pdpp-migration"}}' "$VOLUME" 2>/dev/null || true; }
   [ "$(label_of)" = "$MARK" ] || { echo "$VOLUME is not the volume this step just created; nothing was written to it."; exit 1; }
   undo() {
     if [ "$(label_of)" = "$MARK" ]; then
       docker volume rm "$VOLUME" >/dev/null && echo "Removed $VOLUME, which this step created; the old container and backup are untouched."
     else
       echo "Left $VOLUME alone: it is not the volume this step created."
     fi
   }
   trap undo ERR
   BACKUP_MOUNT=(); [ -d backup ] && BACKUP_MOUNT=(-v "$PWD/backup":/backup:ro)
   docker run --rm -e NAME -v "$VOLUME":/var/lib/pdpp -v "$STAGE":/in:ro ${BACKUP_MOUNT[@]+"${BACKUP_MOUNT[@]}"} "$IMAGE" sh -c '
     set -e
     cp /in/instance-identity.json /var/lib/pdpp/
     chmod 600 /var/lib/pdpp/instance-identity.json
     if [ -d /backup ]; then
       [ ! -e "/var/lib/pdpp/$NAME" ] || { echo "/var/lib/pdpp/$NAME is already on the volume; not overwriting it"; exit 1; }
       cp -p /backup/* /var/lib/pdpp/
     fi'
   if [ -d backup ]; then
     docker run --rm -e NAME -v "$VOLUME":/var/lib/pdpp -v "$PWD/backup":/backup:ro "$IMAGE" node -e '
       const Database = require("better-sqlite3"), fs = require("fs");
       fs.mkdirSync("/tmp/check");
       for (const f of fs.readdirSync("/backup")) fs.copyFileSync("/backup/" + f, "/tmp/check/" + f);
       const summary = (file) => {
         const db = new Database(file, { fileMustExist: true });
         const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = \x27table\x27 AND name NOT LIKE \x27sqlite_%\x27 ORDER BY name").all().map((r) => r.name);
         const rows = Object.fromEntries(tables.map((t) => [t, db.prepare("SELECT COUNT(*) AS n FROM \"" + t + "\"").get().n]));
         const integrity = db.pragma("integrity_check", { simple: true });
         db.close();
         return { integrity, tables: tables.length, rows };
       };
       const original = summary("/tmp/check/" + process.env.NAME), copy = summary("/var/lib/pdpp/" + process.env.NAME);
       console.log(JSON.stringify(copy));
       if (original.integrity !== "ok" || original.tables === 0 || JSON.stringify(original) !== JSON.stringify(copy)) {
         console.error("The copy on the volume does not match the backup:", JSON.stringify(original));
         process.exit(1);
       }
       console.log("The copy on the volume matches the backup.");'
   fi
   trap - ERR EXIT
   drop_stage
   ```

   If this stops with an error, the old container and `backup` are untouched, and the private folder
   holding the identity copy is removed. A step that fails after
   it created the volume removes that volume itself, but only when the volume still carries the mark
   made in this run, so it never removes a volume it did not create. If the stop was "already exists",
   nothing was written and nothing was created. Run step 2 again after the cause is fixed.

3. Only after step 2 printed "matches the backup" (or you had no SQLite file to move), try the new
   container on that volume with a plain `docker run`, next to the stopped old one, and check it.
   Nothing here replaces or removes the old container, whether you run it with `docker run` or
   through Compose. Use the `VOLUME` you set in step 2, and name the mount exactly:

   ```bash
   NEW=pdpp-new
   docker stop "$OLD" 2>/dev/null || true       # frees its port; it is stopped, not removed
   docker run -d --name "$NEW" -v "$VOLUME":/var/lib/pdpp \
     -e PDPP_DB_PATH=/var/lib/pdpp/"$NAME" \
     <the old container's other settings: ports, environment, log options> \
     ghcr.io/pdp-connect/data-connect/reference:main
   ```

   Leave out `-e PDPP_DB_PATH=...` when you had no SQLite file to move (`NAME` is then unset). Then
   check the trial container. Each read must succeed and return a private key, or the check stops;
   only digests are kept in shell variables. Do not run these steps with xtrace (`set -x`, `bash -x`):
   it prints the commands and variables of steps that handle a private key.

   ```bash
   docker inspect -f '{{range .Mounts}}{{.Name}} -> {{.Destination}}{{"\n"}}{{end}}' "$NEW"   # shows "$VOLUME -> /var/lib/pdpp"
   docker ps --filter name="$NEW" --format '{{.Status}}'                                       # it is running, not restarting
   set -o pipefail
   KEY='"private_key":"[^"]*"'     # the identity file's private key member; only its digest is kept
   EMPTY=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855   # the digest of no input at all
   OLD_SUM="$(docker cp "$OLD:/app/data/instance-identity.json" - | tar -xO | grep -o "$KEY" | sha256sum | cut -d' ' -f1)" || { echo "Could not read a private key from the old container's identity file."; exit 1; }
   NEW_SUM="$(docker exec "$NEW" cat /var/lib/pdpp/instance-identity.json | grep -o "$KEY" | sha256sum | cut -d' ' -f1)" || { echo "Could not read a private key from the identity file in $NEW."; exit 1; }
   [ -n "$OLD_SUM" ] && [ -n "$NEW_SUM" ] && [ "$OLD_SUM" != "$EMPTY" ] && [ "$NEW_SUM" != "$EMPTY" ] || { echo "A digest was empty, so a read returned no private key."; exit 1; }
   [ "$OLD_SUM" = "$NEW_SUM" ] || { echo "The identity in $NEW is not the old container's."; exit 1; }
   echo "same identity"
   ```

   The server also refuses to start on a different identity, so a running container that prints
   "same identity" is the one you meant. Open the app and check that your data is there. Only after
   that, switch over:

   - A container you started with `docker run`: remove the stopped original and take its name.

     ```bash
     docker rm "$OLD" && docker rename "$NEW" "$OLD"
     ```

   - A Compose service: stop the trial (`docker stop "$NEW"`; it holds the port and the volume), then
     give the service the volume with an override file and start it with both files. Compose replaces
     the old service container at that point, which is why this comes last. Remove the trial
     afterwards (`docker rm "$NEW"`; the volume stays).

     ```yaml
     volumes:
       pdpp-data:
         external: true
         name: ${VOLUME}   # the name you used in step 2 (export VOLUME first)
     ```

     ```bash
     docker compose -f docker-compose.yml -f volume.override.yml up -d
     ```

   Keep `backup` until the new server has run correctly for as long as you need to be sure.

The image installs Chromium into `/opt/patchright-browsers` and sets
`PLAYWRIGHT_BROWSERS_PATH` to match; do not set that variable in the
deployment. If a deployment sets it to a path without the Chromium revision the
bundled Patchright expects, connectors use `/opt/patchright-browsers` instead
and the server logs one warning. If neither path has it, the server logs an
error at startup naming the path and revision.

### Reverse proxy

Serve a real domain through your HTTPS reverse proxy (Caddy, Traefik, nginx)
pointed at the Core port. Set `PDPP_REFERENCE_ORIGIN` to that domain and add its
hostname to `PDPP_TRUSTED_HOSTS`, so that pages open and owner-session cookies
and OAuth metadata are correct.

The proxy must pass on the original `Host` header and set `X-Forwarded-Proto`.
Caddy and Traefik do both by default. nginx does neither, so add:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
```

## Logs

Docker keeps a container's output in a log file that is never rotated unless
you ask for rotation. Every command and Compose file in this repository asks
for it: the `json-file` driver, rotated at 10 MiB across 5 files (50 MiB per
container). The Neko allocator applies the same limit to the browser
containers it creates, and the canary deploy script applies it to the
replacement container it starts.

- Keep `--log-driver json-file --log-opt max-size=10m --log-opt max-file=5` on
  any `docker run` you write yourself, or `logging:` on your own Compose
  services. Use a different driver or larger limits only if you have chosen a
  bound for them; leaving the options out means no limit.
- The limit applies when a container is created. A container that already
  exists keeps the logging it was created with, so an existing node keeps
  growing its log until you recreate it. Recreating is an outage and
  needs your approval; `docker compose up -d` does it for Compose services
  whose configuration changed, and the upgrade command above does it for the
  quickstart container. A Docker daemon default in `/etc/docker/daemon.json`
  also covers only containers created after it takes effect.
- Check a container with
  `docker inspect --format '{{json .HostConfig.LogConfig}}' pdpp`.

## Verification

```sh
ORIGIN=http://localhost:7662   # or your public address
curl -fsS "$ORIGIN/.well-known/oauth-authorization-server" | head -c 200; echo
curl -s -o /dev/null -w '%{http_code}\n' "$ORIGIN/"   # 307 -> /owner/login (gated)
```

Sign in at `$ORIGIN/`, then open Settings > Troubleshooting for the server's
own checks (`GET /_ref/deployment`).

## Lost password

Set a new password from the machine that runs the container. Records,
connections and app approvals stay. Every browser and owner token is signed
out.

```sh
# quickstart
docker exec -it pdpp node --import tsx \
  reference-implementation/cli/index.ts reset-owner-password
# or, compose:
docker compose exec core node --import tsx \
  reference-implementation/cli/index.ts reset-owner-password
```

The command asks for the new password twice. The container keeps running, and
the new password works at once.

When several people share the server, add the sign-in name of the admin who is
locked out to the end of the command. If you set `PDPP_OWNER_PASSWORD`, change
that value and recreate the container instead.

## Storage and upgrades

- Quickstart: everything (SQLite database, setup state, browser profiles,
  connector artifacts, and the generated credential encryption key) lives on
  the `pdpp_data` volume. Back up the volume.
- Bulk connector artifacts that must survive an upgrade — the Slack workspace
  archive, downloaded statement PDFs — live under
  `/var/lib/pdpp/connector-artifacts`, on that same volume. One volume covers
  them; do not add a second mount.
- Production: records live in the `pdpp-postgres-data` volume, semantic model
  files and first-boot state live in `pdpp-data`, and secrets live in `.env`.
  Back up all three together.

Upgrade by pulling the newer image and recreating; volumes persist. If you
pinned a version, change it first: in your `docker run` command, or for Compose
in `PDPP_CORE_IMAGE` in `.env`.

```sh
docker pull ghcr.io/pdp-connect/data-connect/core:latest && docker rm -f pdpp && <your docker run>
# or, compose:
docker compose pull && docker compose up -d
```

When upgrading to per-session sign-out, take all old Authorization Server
and Resource Server instances out of rotation, let in-flight requests finish,
and stop those instances before the upgraded services accept traffic. Old
instances can keep accepting a browser's bearer after that browser signs out.
Upgrade and restart any separately deployed Console to clear the bearer that
older Console versions cache across browser sessions. Put the Console,
Authorization Server, and Resource Server back into rotation on the same
release. Replacing a single bundled Core container stops its old services and
starts the matched versions together.

`:latest` is the released channel: it moves only when a stable release
succeeds, and it always resolves to the same image as that release's own
version tag. Prefer it for a node you want to keep current.

For a reproducible deployment — pinning a known-good build, or reproducing a
bug against one exact image — name a release version (`core:0.10.0`) instead.
Version tags never move. The default branch has no published image; build it
as described in [Building from `main`](#building-from-main-or-any-commit-with-a-real-identity).

## Revision drift monitoring

Production images bake `PDPP_REFERENCE_REVISION` at build time (see the
Dockerfile). `check-prod-revision-drift.sh` reads that value back out of a
running container, fetches origin, and confirms the running revision is
actually reachable from origin and not too far behind `main`:

```sh
deploy/docker/check-prod-revision-drift.sh <container-name>
```

Exits nonzero on either finding, with the revision-not-on-origin case called
out loudest since it means the running image cannot be traced to any
reviewed commit:

- revision missing, `unknown`, or not a resolvable commit, or not reachable
  from any origin branch — the loudest failure
- revision resolves and is on origin, but more than
  `PDPP_DRIFT_THRESHOLD_DAYS` (default 7) behind `main`

Run it on a schedule (e.g. a daily systemd timer) and alert on nonzero exit.

## Teardown

```sh
docker rm -f pdpp && docker volume rm pdpp_data        # quickstart
docker compose down --volumes                          # production (deletes data)
```

## Related

- [`deploy/railway/README.md`](../railway/README.md) — the Railway pushbutton
  Core target this image was proven on.
- [`deploy/flyio/README.md`](../flyio/README.md) — the Fly.io `fly launch`
  path for the same image.
- [`deploy/railway/core-first-boot.ts`](../railway/core-first-boot.ts) — the
  first-boot credential encryption-key bootstrap. Owner-password setup is
  handled by the reference server's `/setup` flow.
- [`scripts/docker-core-first-boot.test.ts`](../../scripts/docker-core-first-boot.test.ts)
  covers the local Core first-boot contract.
- [`../../docker-compose.yml`](../../docker-compose.yml) — the
  development/owner stack (connector credentials, fixtures, browser services);
  not the self-host entry point.
