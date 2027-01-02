# Deploy a PDPP Core node with Docker

Two paths, by intent:

- **Quickstart** — one `docker run`, SQLite on a named volume. Start here.
- **Production** — the same one-service Core Compose stack with Postgres +
  pgvector for a node you intend to keep.

Both use the root `Dockerfile` `core` target. That target builds the same
bundled Core runtime as the Railway button and the Fly.io launch path: the
operator console listens on container port `3000`, and the Authorization
Server and Resource Server listen on loopback inside the container. The
published image is `ghcr.io/pdp-connect/data-connect/core:*`; it bundles
Patchright/Chromium, enables semantic search downloads, and persists runtime
state under `/var/lib/pdpp`.

The repository also still has `deploy/docker/Dockerfile`. Its `core` stage
now bundles the console and AS/RS too, but it does not implement the
OCI/runtime identity contract described below. Use the root
`Dockerfile --target core` for the bundled Core release image and that
identity contract.

## What you need

- A 64-bit Linux server, x86-64 or ARM, with Docker Engine. Production also needs the
  Docker Compose plugin (`docker compose version` shows it), `curl` and OpenSSL.
- Memory: 4 GB. With little data the server uses less than 1 GB, but data sources that sign
  in through a browser and a long history need more. The production database settings are
  made for a server with 4 GB.
- Disk: about 4 GB for the images, up to 3 GB more for the newer image during an update, and
  room for your data and for a backup of it. The production database can use about 8 GB
  more for a while when it writes a lot. Under Settings > Troubleshooting >
  Free space, DataConnect says “Disk space is running low” when less than
  5 GiB (about 5.4 GB) is free. Make more room on this disk before updating
  or restarting DataConnect. PostgreSQL has a separate Free space (database)
  check. For it, set `PDPP_PG_DISK_PATH` to a folder on the disk of PostgreSQL
  that DataConnect can read; without it, DataConnect does not know how much
  space that disk has.
- Outgoing internet access: to `ghcr.io` for DataConnect and the support for each service,
  to Docker Hub for PostgreSQL, to `huggingface.co` for the model that searches by meaning,
  and to the services you connect.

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
owner password. If the server has no screen, see
[Open a server without a screen](#open-a-server-without-a-screen). Then
[connect your first data source](#connect-your-first-data-source).

Records, browser profiles, connector artifacts, and the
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

The first makes the advertised OAuth metadata match the real origin. The
second lets you also sign in at `localhost` on the server itself; without it,
sign-in there is refused. An image from before pages opened at the advertised
origin needs it for your domain too, or every page answers "Host not allowed".
See [Reverse proxy](#reverse-proxy) for what the proxy must send.

[Back up the volume](#back-up-regularly) before you recreate the container: the new one
can be a newer version. See [Storage and upgrades](#storage-and-upgrades).

### Open a server without a screen

`localhost` is the server itself. To use the page from your own computer without opening
a port, run this on your own computer, with your sign-in name and your server's address,
and leave it open:

```sh
ssh -L 7662:localhost:7662 you@your-server
```

Then open `http://localhost:7662/setup` in the browser on your own computer. This works
for the production setup too.

### Use a tunnel for remote MCP access

**Bring your own tunnel.** Serve your public hostname over HTTPS, preserve
the original `Host`, set `X-Forwarded-Proto` to `https`, and pass the visitor's
address in `X-Forwarded-For`. See [Reverse proxy](#reverse-proxy) for the
requirements.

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

If the container already exists, back up the volume, then recreate the container
with the same volume and updated environment. The new container can be a newer
version; see [Storage and upgrades](#storage-and-upgrades). The tunnel needs to
forward the public hostname to the local address above; do not publish the
container port directly.

Keep `PDPP_BIND_HOST=127.0.0.1` behind a tunnel or proxy too. It applies inside
the container, where only the console is published.

## Production

[`docker-compose.yml`](./docker-compose.yml) runs one Core application service
plus Postgres with pgvector. No repository clone required:

Download the Compose file, example configuration, and secret helper into an empty directory. The commands need `curl`, OpenSSL and Docker Compose.

```sh
FROM=https://raw.githubusercontent.com/PDP-Connect/data-connect/main/deploy/docker
mkdir -p pdpp && cd pdpp &&
  curl -fsSL --fail-early --remote-name-all \
    "$FROM/docker-compose.yml" "$FROM/.env.example" "$FROM/generate-secrets.sh" &&
  (umask 077 && { [ -e .env ] || cp .env.example .env; }) &&
  bash generate-secrets.sh --write .env &&
  docker compose pull &&
  docker compose up -d
```

If the block stops halfway, return to the parent folder and run it again. It keeps
your `.env` and downloads `docker-compose.yml` again. If you have already changed
`docker-compose.yml`, run only the last three commands, inside the `pdpp` folder.
Never copy `.env.example` over an existing `.env`.

The helper fills the credential encryption key and Postgres password without
printing their values. It keeps values you have already set. For the Postgres
password, leave it empty for the helper, or use only letters, digits and `. _ ~ -`.
Compose uses both values, and Core needs the credential encryption key to boot.
Run the helper before starting a production node, where an empty Postgres
password would otherwise default to `pdpp`. Keep `.env` with your backups and
out of version control.

Leave `PDPP_OWNER_PASSWORD` empty to claim the node at `http://localhost:7662/setup`.
Follow `docker compose logs -f core` until the one-time setup token appears. Set an owner password in `.env` before starting if you manage that secret separately. A nonempty value bypasses the setup wizard. If the server has no screen, see [Open a server without a screen](#open-a-server-without-a-screen). Then [connect your first data source](#connect-your-first-data-source).

For a local port other than 7662, for example 8080, set `PDPP_WEB_PORT=127.0.0.1:8080` and `PDPP_REFERENCE_ORIGIN=http://localhost:8080` in `.env`. The optional variables in `.env.example` are all read by this Compose file. For public access, configure HTTPS and the trusted host as described below.

For a public tunnel or reverse proxy, set `PDPP_REFERENCE_ORIGIN` to its HTTPS
origin and add its hostname to `PDPP_TRUSTED_HOSTS`. Keep
`localhost,127.0.0.1` in the list for the Core service's internal requests.

Compose publishes the port only on the machine it runs on. A proxy or tunnel on
the same machine can use it. A proxy or tunnel that runs in a container of its own
cannot use that address; connect it as described in
[A proxy in its own container](#a-proxy-in-its-own-container).

To open DataConnect from other devices, for example your phone at home, set these in
`.env`, with your machine's address:

```sh
PDPP_WEB_PORT=7662
PDPP_REFERENCE_ORIGIN=http://192.168.1.5:7662
PDPP_TRUSTED_HOSTS=localhost,127.0.0.1,192.168.1.5
```

A port without an address is open to every network the machine is on, and the
connection to it is plain HTTP. For a proxy on another machine, set the port the same
way, and use the proxy's HTTPS origin and hostname in the other two.

To enable the API-backed Google Maps Data Portability source, create a Google
OAuth client for your PDPP origin and add this callback URL to it in Google:
`https://pdpp.example.com/_ref/provider-auth/callback`. Google app details are
entered in Settings, under Sign-in apps for data sources. A Gmail/Google app
password cannot authorize the Google Data Portability API.

**Browser-backed connectors:** the `core` image includes full Patchright
Chromium and Xvfb. Core defaults every local browser session to headed mode
under the managed virtual display while preserving per-connector persistent
profiles and direct-CDP streaming. Set `PDPP_BROWSER_HEADLESS=1` only for the
advanced deployment-wide headless/minimal path. n.eko remains optional and
headed: when configured, the runtime attaches to its remote CDP browser.

The image installs Chromium into `/opt/patchright-browsers` and sets
`PLAYWRIGHT_BROWSERS_PATH` to match; do not set that variable in the
deployment. If a deployment sets it to a path without the Chromium revision the
bundled Patchright expects, connectors use `/opt/patchright-browsers` instead
and the server logs one warning. If neither path has it, the server logs an
error at startup naming the path and revision.

### Reverse proxy

Serve a real domain through your HTTPS reverse proxy (Caddy, Traefik, nginx)
pointed at the Core port. Set `PDPP_REFERENCE_ORIGIN` to that domain, so that
pages open there and owner-session cookies and OAuth metadata are correct. Set
`PDPP_TRUSTED_HOSTS` to `localhost,127.0.0.1` and the domain's hostname, so that
you can also sign in at `localhost` on the server itself. An image from before
pages opened at the advertised origin needs the hostname there too.

Changing either setting in `.env` does nothing until Core is recreated with
the new values: run `docker compose up -d` in the folder with the Compose
file. With `docker run`, recreate the container with the new `-e` values
instead. Until then the old origin and host list still apply.

The proxy must pass on the original `Host` header, set `X-Forwarded-Proto`, and
report the visitor's address in `X-Forwarded-For`. Caddy and Traefik do this by
default. For nginx, put this in the `server` block that already serves your
domain over HTTPS (`listen 443 ssl;`, `server_name your-domain;`, and your
certificate lines). If no such block exists yet, create one with those lines
first; the lines below alone do not make nginx answer for the domain:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
client_max_body_size 50m;

location / {
  proxy_pass http://127.0.0.1:7662;
}

# Files attached to records. Match PDPP_BLOB_UPLOAD_MAX_BYTES if you change it.
location = /v1/blobs {
  client_max_body_size 2048m;
  proxy_http_version 1.1;
  proxy_request_buffering off;
  proxy_send_timeout 300s;
  proxy_read_timeout 300s;
  proxy_pass http://127.0.0.1:7662;
}

# Uploads of export files
location ~ ^/_ref/connectors/[^/]+/manual-upload- {
  client_max_body_size 0;
  proxy_request_buffering off;
  proxy_pass http://127.0.0.1:7662;
}
```

nginx refuses anything over 1 MB unless you change that. `50m` leaves room for
the batches a computer sends when it syncs to this server. A file attached to a
record can be up to 2 GiB through `/v1/blobs`. For a different limit, set
`PDPP_BLOB_UPLOAD_MAX_BYTES` in Compose and change `2048m` to match. Export
uploads have no limit in nginx. nginx forwards both kinds of upload as they
arrive. DataConnect checks the sender before it reads the file.

Caddy also gets the certificate for you. When Caddy runs on the same machine, this is the
whole `Caddyfile`. Your domain must lead to the machine, and ports 80 and 443 must be open:

```caddy
your-domain {
  reverse_proxy 127.0.0.1:7662
}
```

#### Traefik (bring your own)

Set up an HTTPS router for your domain and send requests to the Core address
and port above. Keep the original `Host` and pass `X-Forwarded-Proto` and
`X-Forwarded-For`. Use the same HTTPS domain for `PDPP_REFERENCE_ORIGIN`
and include its hostname in `PDPP_TRUSTED_HOSTS`. If you configure upload
limits or buffering, let device batches through and stream export files to
Core. If Traefik runs in a container, use the Docker network described below.

#### A CDN in front of the proxy

With a CDN in front of your proxy, add its published address ranges to
`PDPP_TRUSTED_PROXIES` to let DataConnect find the visitor's address in
`X-Forwarded-For`. DataConnect counts sign-in attempts by visitor and also
applies a shared limit to attempts coming through the proxy. Separate the
ranges with commas. The value replaces the built-in one, so keep
`127.0.0.1,::1` in it:

```sh
PDPP_TRUSTED_PROXIES=127.0.0.1,::1,198.51.100.0/24,2001:db8:100::/40
```

The two ranges are examples. Put the line in `.env` for Compose, or pass it with
`-e` to `docker run`, and recreate the container. List only addresses that no
visitor can have. When the CDN publishes new ranges, update the value.

#### A proxy in its own container

Inside a container, `127.0.0.1` is that container, so the proxy cannot reach Core
at `127.0.0.1:7662`. Put the proxy on Core's Docker network and send requests to
Core's container port, `3000`.

With the production Compose file, the network is named after the folder the file
is in, or after `COMPOSE_PROJECT_NAME` if `.env` sets it, as after going back.
`docker network ls` shows the name. For a folder named `pdpp`:

```sh
docker network connect pdpp_default your-proxy-container
```

Then point the proxy at `http://core:3000`. To keep the connection when the proxy
container is replaced, add `pdpp_default` as an external network in the proxy's
own Compose file, and put the proxy service on it:

```yaml
services:
  proxy:
    networks:
      - pdpp
networks:
  pdpp:
    external: true
    name: pdpp_default
```

In that container use `core:3000`. For
Caddy, `reverse_proxy core:3000`; for nginx, `proxy_pass http://core:3000;`
in every `location` block above, including both upload routes.

For quickstart, create a network and connect the existing `pdpp` container
and your proxy. Replace `your-proxy-container` with its container name:

```sh
docker network create pdpp-proxy
docker network connect pdpp-proxy pdpp
docker network connect pdpp-proxy your-proxy-container
```

Point the proxy at `http://pdpp:3000`. When you replace the DataConnect
container, including during an update, run `docker network connect pdpp-proxy pdpp`
again or add `--network pdpp-proxy` to the new `docker run` command.

#### Check the address before sharing it

Open `https://your-domain/.well-known/oauth-authorization-server` in a browser.
Find `issuer`. It must match the address you open, for example
`https://your-domain`. An app uses this address even if you can sign in at another one.

- If you see `http://` or a different name, set `PDPP_REFERENCE_ORIGIN` to the
  full HTTPS address. Put just the domain name alongside `localhost,127.0.0.1`
  in `PDPP_TRUSTED_HOSTS`. Recreate Core as described [above](#reverse-proxy)
  and check again.
- If you see **Host not allowed** and the settings already match, check that the
  proxy sends the name you typed in the browser. In Caddy, remove any
  `header_up Host` override on this route. In nginx, use
  `proxy_set_header Host $host;`. Reload the proxy and open the address again.
- Use `https://` when you sign in. If `http://` opens the sign-in form instead
  of taking you to HTTPS, close it and set the proxy to redirect HTTP to HTTPS.
  Caddy does this automatically with the example above.

## Connect your first data source

1. Sign in. Home shows **Add a data source**. Choose it, then choose a service.
2. The first time you use a service, DataConnect downloads its support. This can take a
   minute, and the page goes on by itself.
3. The page says what the service needs: your sign-in, a key, or a file that you export
   there. To try DataConnect without giving it a sign-in, choose **WhatsApp**: export one
   chat on your phone, choose the file and select **Import**.
4. When the page says that the import or the first sync is complete, choose **Open
   records**. If you see your records, the server works.

Next, [connect an assistant](../../README.md#connect-an-assistant).

## Logs

Docker's `json-file` logs grow without a bound unless rotation is configured.
The Quickstart command and the Production Compose services in this guide
explicitly configure it: 10 MiB across 5 files (50 MiB per container).
Other containers may use different logging settings. The Neko allocator
applies the same limit to the browser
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
  whose configuration changed, and the [update steps](../../README.md#update-your-server) do it for the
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

The command asks for the new password twice and prints a new recovery code, which
replaces the one you had. The container keeps running.

If you set `PDPP_OWNER_PASSWORD`, the password stays the one in that setting: to
change it, change the value and recreate the container. For this owner the command
asks for no password and prints a one-time code.

If the sign-in page then says there were too many attempts, choose its link for a
forgotten password (`/owner/recover`) and enter the code the command printed. A
right code is accepted at any time and works once. With `PDPP_OWNER_PASSWORD`, the
page then takes you to the sign-in page, where this browser has attempts of its
own. With a password you know, these ways in can help too:

- a browser you have signed in with since the password was last changed, or since
  you last signed devices out;
- a restart of the container, after which the count of attempts starts again. The
  count can fill up again before you sign in; the code does not depend on it.

When several people share the server, add the sign-in name of the admin who is
locked out to the end of the command.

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

  `pdpp-data` and `pdpp-postgres-data` are logical Compose volume keys. Unless the configuration explicitly overrides a volume name, Docker Compose prefixes the actual volume name with the Compose project name (for example `myproject_pdpp-data`). A different project has different volumes. The quickstart’s `pdpp_data` is a literal Docker volume name, not a Compose key.

**Back up before you recreate the container, also when you only change a
setting.** Going back to an older version on the same data is not supported, and
a recreated container can be a newer version than the one it replaces:

- `core:latest` was pulled again after the old container was made.
- The old container named another version, and the new command or a newly
  downloaded Compose file says `core:latest`. Compose uses the version in
  `PDPP_CORE_IMAGE` in `.env`; without it, the one in `docker-compose.yml`, which is
  `core:latest` in files downloaded since 24 December 2026.

To change a setting and keep the version, name the version you have, for example
`core:0.10.0`.

**The first start after an upgrade can take longer.** The app does not answer
while the server prepares the database. A database of 120 GB needed between half a
minute and two minutes; a slow disk can need more. Let it finish, and follow it
with `docker logs -f pdpp` (Compose: `docker compose logs -f`). After about three
minutes Compose can show the container as "unhealthy" although the work goes on: do
not stop it for that. If it is stopped, it continues at the next start.

**Searches are slower for a while after that.** When the app answers again, the
server still updates older history and rebuilds the search index in the background.
You can use everything during that time. The work takes minutes on a small server and
can take several hours for a database of 120 GB on a slow disk. Until it is finished,
a single search can take half a minute or longer there, and the first search by
meaning after a restart up to three minutes. No setting pauses the work. The only way
back is a backup from before the upgrade, so make one first.

The steps, with the backup and the way back, are in the README:
[for the quickstart](../../README.md#update-your-server) and
[for Compose](../../README.md#update-a-docker-compose-server). You need no newer
`docker-compose.yml` unless the release notes say so.

**If you also replace `docker-compose.yml`:** up to version 0.11.0 it opened the port to
every network. The newer file opens it only on the machine itself. If other devices or a
proxy on another machine use the port, set `PDPP_WEB_PORT=7662` in `.env`. If a proxy in
a container used this machine's address, connect it as described in
[A proxy in its own container](#a-proxy-in-its-own-container).

**Settings > Troubleshooting** shows the background work. It is finished when all of
this is true:

- "Older history", if it is listed, says that it is updated.
- "Text search" and "Semantic search" are not listed under "Measuring and rebuilding".
- No line says that search is catching up. A line that says search is missing records
  means that the work is stuck, not finished.

The two search rows can disappear for a minute between two parts of the work, so
look again after a few minutes. Let the work finish before you restart the server:
after a restart, the history continues where it was, but the index of a source that
was not finished starts again.

If the background work disturbs you too much, go back: stop the server,
restore the backup you made before the upgrade,
[mark the data as restored](#after-you-restore-a-backup), and start the version you had.
Without that restore, version 0.25.1 on PostgreSQL can return an empty file for an attachment stored in pieces.
What was synced after that backup is not in it. Access you ended and data you deleted after
that backup come back too: end or delete them again.

### Updating the shared browser in a locally built stack

If you use `docker-compose.neko.yml`, save your current checkout and
`.env.docker` before updating. Older copies of `.env.docker` may still pin the
browser and video relay to their old versions. Delete the `NEKO_BASE_IMAGE`
and `TURN_IMAGE` lines unless you deliberately chose different images. Rebuild
the shared browser and restart the stack with the same Compose project name,
profiles, and settings file. If you use the `turn` profile, pull the relay
image before restarting it.

Browsers created on demand keep their saved sign-ins. A browser that is
already open can keep using the previous version until it stops.

To go back, restore the previous checkout and its saved `.env.docker`
together so the relay image and its startup options match, then rebuild and
restart with the same profile storage.

The static shared browser in this development stack stores sign-ins inside
its container, so recreating that container clears its sign-ins.

### Moving from PostgreSQL 16 to 18

For a new server the example `.env` chooses 18. A server whose existing
`.env` has no `PDPP_POSTGRES_IMAGE` stays on 16; keep the old file.
PostgreSQL 16 is supported until [November 2028](https://www.postgresql.org/support/versioning/).

Use the [backup and restore steps](../../README.md#update-a-docker-compose-server)
to restore into a new Compose project, with the current Compose file and
`PDPP_POSTGRES_IMAGE=pgvector/pgvector:pg18` in its new `.env`. The data volume
name and mount path have not changed. Leave the previous project and its
volume intact; allow enough disk for two copies of the database and its backup.
Restoring a large database can take a long time. Verify the restored records, files and access settings.

For an early rollback, stop the new project, restore the old settings and
start the old project on its untouched volume. Follow
[After you restore a backup](#after-you-restore-a-backup). Data collected only
on the new project is not in that volume.

For a later rollback, PostgreSQL cannot open its newer data directory with
version 16. The tested small-database path was a **plain text** dump made by
PostgreSQL 18, removing the `SET transaction_timeout` line, and restoring
into an empty 16 database (a separately named project). This is not a
general backwards-compatibility guarantee: keep the 18 backup and volume,
check the dump and restore errors, and verify the data before using it.
Do not restore over an existing database.

### Back up regularly

Updates are not the only risk: a disk can fail. Make a backup with step 2 of the update
steps ([quickstart](../../README.md#update-your-server),
[Compose](../../README.md#update-a-docker-compose-server)), then start the server again
with `docker start pdpp` or `docker compose start core`. Nothing in DataConnect does this
for you. Backups and restores can be quiet for a long time; follow the existing completion checks instead of relying on progress messages.

Restarting an already-created stopped container can use its locally cached images without an internet connection. That is not an update: pulling or building an image, or recreating containers whose images are missing, may need network access. It also does not establish that external data sources work offline.

Write the version you have next to the backup, and copy both to another computer. The
backup contains your data, your keys and your saved sign-ins, so keep every copy private.

### Move to another computer

This is also the way to test a backup. Do not let both servers run at the same time: they
would sync the same accounts.

1. On the old computer, make a backup and leave the server stopped.
2. Copy the backup to the new computer. Compose: put the backup folder into a new, empty
   folder and copy the two settings files out of it:

   ```sh
   BACKUP=pdpp-backup-20261224-201500
   cp "$BACKUP"/.env "$BACKUP"/docker-compose.yml .
   ```

   If the address or port changes, first make a private working copy of the backup
   folder. Edit `PDPP_WEB_PORT`, `PDPP_REFERENCE_ORIGIN` and `PDPP_TRUSTED_HOSTS`
   in the working copy's `.env` before restoring. Keep the original backup unchanged;
   use the working copy's folder name in the restore block.
3. In the folder that holds the backup, follow "To go back" in the README, with the
   version you had: [quickstart](../../README.md#update-your-server) or
   [Compose](../../README.md#update-a-docker-compose-server).
4. For quickstart, set a new address and port in the `docker run` command before
   starting. For Compose, if only the final start fails on the port, correct the
   port and matching origin in `.env` and run `docker compose up -d`; do not restore again.
5. Sign in and check that your records are there. Until then, keep the old server's data.
   After a test, stop the new server before you start the old one again.

### After you restore a backup

Your computers remember what they already sent to the server. A restored server no longer
has what they sent after the backup. Tell it that it was restored, so that they send it
again. Do this each time you restore a backup, **before the server starts**. If the server
starts first, a computer can sync at once and leave those records out.

On Fly.io and Railway, follow the steps in their guides instead
([Fly.io](../flyio/README.md#rollback-and-teardown),
[Railway](../railway/README.md#rollback-and-cleanup)).

Use the version that you will start, here `0.10.0`. A newer version would upgrade the
restored database. Versions before 0.10.0 do not have this command and do not need it.

```sh
# docker run (the volume and the version from your own command):
docker run --rm -v pdpp_data:/var/lib/pdpp ghcr.io/pdp-connect/data-connect/core:0.10.0 \
  node --import tsx reference-implementation/scripts/mark-storage-restored.ts --db /var/lib/pdpp/pdpp.sqlite

# or, compose, after you set PDPP_CORE_IMAGE in .env to that version:
docker compose run --rm core \
  node --import tsx reference-implementation/scripts/mark-storage-restored.ts
```

If your `docker run` command sets `PDPP_DATABASE_ENCRYPTION_KEY`, set it here too. The
command ends with `storage epoch advanced for N connection(s)`. `N` counts the accounts and
computers in the backup; if it is 0 although you had some, the volume or the path is wrong.
Invitations and sign-in help links that nobody used yet stop working: make new ones.

After an upgrade from a version before v0.11.0, an app that asks for only some of
the fields you allowed also gets the fields that its approval lists as required.
These are always fields that you had allowed.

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
becomes GitHub's Latest, and it always resolves to the same image as that release's own
version tag. Prefer it for a node you want to keep current.

For a reproducible deployment — pinning a known-good build, or reproducing a
bug against one exact image — name a release version (`core:0.10.0`) instead.
Version tags never move. The default branch has no published image; build it
as described in [Building from `main`](#building-from-main-or-any-commit-with-a-real-identity).

## A `reference` server you built yourself

Skip this section if you run the `core` image, as the Quickstart and Production
sections do.

`reference` and `reference-browser` are the server without the console. They are
not published for download. You have one only if you built it from this
repository, for example with the root `docker-compose.yml`, which names its own
build `ghcr.io/pdp-connect/data-connect/reference:main`. Build the new version
before you follow the steps below, because they use that name:

```bash
docker compose build reference
```

These images keep the server's identity on a volume. The server's identity file,
`instance-identity.json`, lives in `PDPP_DATA_DIR` (`/var/lib/pdpp`). Attached desktops depend on
it, so it must sit on a volume: in the container's own folder it is new for every
new container. The image's `VOLUME` line alone makes an anonymous volume, which is gone when the
container is recreated. Mount a named one:

```bash
docker run -v pdpp-data:/var/lib/pdpp ghcr.io/pdp-connect/data-connect/reference:main
```

The compose files in this repository already do this (`pdpp-data:/var/lib/pdpp`). A SQLite database
in a standalone SQLite-backed container belongs on a kept volume too: `PDPP_DB_PATH=/var/lib/pdpp/pdpp.sqlite`.
The current root Compose stack requires Postgres; its default SQLite path
(`/root/.pdpp/pdpp.sqlite`, on `pdpp-home`) is not the record store in that stack.

**Upgrading a container that already exists.** Before 4 December 2026 the identity file was in the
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
   If you go back to it, or to the old container, after a computer has synced to the new server,
   [mark the data as restored](#after-you-restore-a-backup) first, with the image and the database
   path of the server you go back to.

## Revision drift monitoring

Production images bake `PDPP_REFERENCE_REVISION` at build time (see the
Dockerfile). `check-prod-revision-drift.sh` reads that value back out of a
running container, fetches the configured main branch (default `origin/main`),
and checks the revision against locally tracked remote branches and the date of
`main`. Run it from a checkout of this repository:

```sh
deploy/docker/check-prod-revision-drift.sh <container-name>
```

Exits nonzero on either finding, with the revision-not-on-origin case called
out loudest since it means the running revision cannot be traced to the
locally known remote-tracking branches:

- revision missing, `unknown`, or not a resolvable commit, or not reachable
  from an origin remote-tracking branch, or sharing no history with main — the loudest failure
- revision resolves and is on an origin remote-tracking branch, but its commit
  date is more than `PDPP_DRIFT_THRESHOLD_DAYS` (default 7) days behind `main`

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
