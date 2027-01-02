# DataConnect

DataConnect copies your data from the services you use to your own computer or
server and asks your approval before an assistant such as ChatGPT or Claude
can read it.

Download it for Mac, Windows or Linux at [dataconnectapp.com](https://dataconnectapp.com).

## Download the desktop app

You need:

- A Mac with macOS 13.5 or later, a Windows computer (x64), or a Linux computer (x86-64).
- An AI assistant that can add an MCP server, such as ChatGPT, Claude, Claude Code or Codex.

Choose an installer from the [latest release](https://github.com/PDP-Connect/data-connect/releases/latest).

- On a Mac, open the file that ends in `aarch64_signed.dmg` for an Apple chip
  (M1 or later), or `x86_64_signed.dmg` for an Intel chip. Move DataConnect to Applications.
  On an Intel Mac you can search by words, but not by meaning.
- On Windows, run the `x64-setup.exe` installer. Windows warns about it because it is not
  signed yet: choose **More info**, then **Run anyway**.
- On Linux, install the `amd64.deb` on Debian or Ubuntu, or use the `amd64.AppImage`.

If macOS blocks the app, you have a file without `_signed` in its name. Delete
that app and use the `_signed.dmg` file.

Then open DataConnect and choose **Add a data source**. Next:
[connect an assistant](#connect-an-assistant). You can skip the server part.

DataConnect does not tell you about new versions. To update, quit it
(**Settings > This computer > Quit DataConnect**), download the new installer
and replace the app. Your data stays.

Removing the desktop app does not delete your data or settings. They stay in dev.dataconnect in your system’s app data folder (Mac: ~/Library/Application Support; Windows: %APPDATA%; Linux: ~/.local/share or $XDG_DATA_HOME). A downloaded browser stays in .dataconnect/browsers in your home folder. Launch at login stays in your system’s startup items; turn it off in Settings before removing the app.

## Run on your own server

Run this on a Linux server with Docker. It makes DataConnect available on
that machine at port 7662. If you do not have Docker yet,
[install Docker Engine](https://docs.docker.com/engine/install/) first, or use the
desktop app instead.

The first start downloads the server, so it needs a few minutes and several
gigabytes of free disk space.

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

If that machine has no screen, run this on your own computer and open the
address below in a browser on that computer:

```sh
ssh -L 7662:localhost:7662 you@your-server
```

Open <http://localhost:7662/setup> in a browser on that machine, or on your own
computer while the `ssh` command runs. Follow the logs until `setupToken` appears.
Enter that code, choose a password and sign in. On Home, choose **Add a data source** to bring in your first
records: [the steps](deploy/docker/README.md#connect-your-first-data-source).

Press Ctrl+C to stop following the logs. Your data stays in the `pdpp_data` volume.

### Update your server

These steps are for the command above. If you installed with Docker Compose, use
[the Compose steps](#update-a-docker-compose-server).

Allow time for this. The server is off while the backup runs, and the backup needs
free disk space, up to about the size of your data. Check `df -h .` for the backup
folder and allow room for a second copy of your data on the Docker storage disk
if you restore. Read the
[release notes](https://github.com/PDP-Connect/data-connect/releases) of the new version
first: they say if there is something to do before you update.

1. Note the version you have and the volume that holds your data. Save the container's
   environment settings, mounts and port mappings in a private file beside the backup.
   It may contain passwords and keys. Use those same settings when you recreate it.
   You need the version and the volume too:

   ```sh
   docker inspect pdpp --format 'version {{index .Config.Labels "org.opencontainers.image.version"}}, volume {{range .Mounts}}{{if eq .Destination "/var/lib/pdpp"}}{{.Name}}{{end}}{{end}}'
   ```

2. Stop the server and save a backup. It contains the key that protects your saved
   sign-ins, so keep it private:

   ```sh
   BACKUP=pdpp-backup-$(date +%Y%m%d-%H%M%S).tgz
   echo "Backup file: $BACKUP"
   docker stop pdpp &&
     (umask 077 && docker run --rm --entrypoint tar --volumes-from pdpp:ro \
       "$(docker inspect pdpp --format '{{.Image}}')" -czf - -C /var/lib/pdpp . > "$BACKUP") &&
     echo "Backup saved: $BACKUP"
   ```

   The backup can run quietly for a long time, especially on a slow disk.
   Continue only if you see "Backup saved". If you don't, or if you only want a backup,
   `docker start pdpp` starts the server again as it was. If power or internet fails
   while it is stopped, use that same command. If the disk ran out of space, remove
   only the unfinished file named in "Backup file"; keep completed backups.
   Copy the backup to another
   computer too: [why, and how to move there](deploy/docker/README.md#back-up-regularly).

3. Get the newest version and remove the old container:

   ```sh
   docker pull ghcr.io/pdp-connect/data-connect/core:latest && docker rm pdpp
   ```

   Then run the `docker run` command above again, with the volume you noted and any
   settings you saved. Your data stays in that volume. Follow `docker logs -f pdpp`
   and allow time for database preparation. When the app answers, sign in and
   check **Settings > Troubleshooting** ([verification](deploy/docker/README.md#verification)).
   If the update fails, use the steps below to go back.

**To go back**, restore the backup into a new volume. An older version cannot safely use
data that a newer one has opened. Check free space on the Docker storage disk
with `df -h` at its storage directory. Allow room for the restored data as well
as the backup. Change the first two lines to your backup and the version you noted:

```sh
BACKUP=pdpp-backup-20261224-201500.tgz
VERSION=0.10.0
VOLUME=pdpp_restored_$(date +%Y%m%d_%H%M%S)
IMAGE=ghcr.io/pdp-connect/data-connect/core:$VERSION
echo "Restore volume: $VOLUME"
docker run --rm -i --user 0 --entrypoint tar -v "$VOLUME":/var/lib/pdpp \
  "$IMAGE" -xzf - -C /var/lib/pdpp < "$BACKUP" &&
  docker run --rm -v "$VOLUME":/var/lib/pdpp "$IMAGE" \
    node --import tsx reference-implementation/scripts/mark-storage-restored.ts \
    --db /var/lib/pdpp/pdpp.sqlite &&
  EXISTING=$(docker container ls -a --filter 'name=^/pdpp$' --format '{{.Names}}') &&
  { [ -z "$EXISTING" ] || docker rm -f pdpp; } &&
  echo "Restored into the volume $VOLUME"
```

The second command makes your computers send again what the backup does not hold. Don't
start the server without it: [why](deploy/docker/README.md#after-you-restore-a-backup).
If you set `PDPP_DATABASE_ENCRYPTION_KEY` for your server, add it to the second command
with `-e` too. If you go back to a version before 0.10.0, leave the second command out:
that version does not have it.

The restore can run quietly for a long time. Wait for the commands to finish.
If the block stops halfway, run it again. It uses a new volume each time.
If space ran out, remove only the unfinished volume named in "Restore volume",
after confirming it was created by this restore and has no running container.

When you see "Restored into the volume", run the `docker run` command above with that
volume instead of `pdpp_data`, the version you noted instead of `latest` (for example
`core:0.10.0`), and any settings you added yourself. The volume of the updated server
stays until you delete it. Follow `docker logs -f pdpp`, then sign in, check
**Settings > Troubleshooting**, and verify that your records are there.
See [verification](deploy/docker/README.md#verification).

A restored backup also brings back app access and data that you removed after you
made it. Remove them again.

### Update a Docker Compose server

These steps are for the PostgreSQL setup in the
[Docker deployment guide](deploy/docker/README.md#production). Run them in the folder
that contains `docker-compose.yml` and `.env`. Here too, read the
[release notes](https://github.com/PDP-Connect/data-connect/releases) first.

1. Note the version you have. You need it to go back:

   ```sh
   docker inspect "$(docker compose ps -q core)" --format '{{index .Config.Labels "org.opencontainers.image.version"}}'
   ```

2. Stop the server and save a backup of the settings, the database and the files. It
   contains your keys and passwords, so keep it private:

   ```sh
   BACKUP=pdpp-backup-$(date +%Y%m%d-%H%M%S)
   echo "Backup folder: $BACKUP"
   docker compose stop core &&
     (umask 077 && mkdir "$BACKUP" && cp .env docker-compose.yml "$BACKUP"/ &&
       docker compose exec -T postgres pg_dump -U pdpp -Fc pdpp > "$BACKUP"/database.dump &&
       docker compose run --rm --no-deps -T --entrypoint tar core \
         -czf - -C /var/lib/pdpp . > "$BACKUP"/files.tgz) &&
     echo "Backup saved: $BACKUP"
   ```

   The backup can run quietly for a long time, especially on a slow disk.
   Continue only if you see "Backup saved". If you don't, or if you only want a backup,
   `docker compose start core` starts the server again as it was. If power or internet
   fails while it is stopped, use that command. Check `df -h .` before the backup;
   allow room for the database dump and files. If space ran out, remove only the
   unfinished folder named in "Backup folder". Copy the folder to
   another computer too: [why, and how to move there](deploy/docker/README.md#back-up-regularly).

3. See which version the update will start:

   ```sh
   docker compose config --images
   ```

   The line with `data-connect/core` must end in `:latest` or in the version you want. If it
   does not, set it in `.env`. A `docker-compose.yml` that you downloaded before
   24 December 2026 names the old version 0.7.62, so it needs this line:

   ```sh
   PDPP_CORE_IMAGE=ghcr.io/pdp-connect/data-connect/core:latest
   ```

   If `PDPP_CORE_IMAGE` stands in `.env` more than once, as after going back, change the
   last one. Then update:

   ```sh
   docker compose pull && docker compose up -d
   ```

   Follow `docker compose logs -f core` and allow time for database preparation.
   When the app answers, sign in and check **Settings > Troubleshooting**
   ([verification](deploy/docker/README.md#verification)). If the update fails,
   use the steps below to go back.

**To go back**, restore the backup into new volumes. Check free space on the Docker
storage disk with `df -h` at its storage directory. Allow room for the restored
database and files as well as what you already have. Change the first two lines to
your backup and the version you noted:

```sh
BACKUP=pdpp-backup-20261224-201500
VERSION=0.10.0
PROJECT=pdpp-restored-$(date +%Y%m%d-%H%M%S)
echo "Restore project: $PROJECT"
docker compose down &&
  cp "$BACKUP"/.env "$BACKUP"/docker-compose.yml . &&
  printf '\n%s\n' "COMPOSE_PROJECT_NAME=$PROJECT" \
    "PDPP_CORE_IMAGE=ghcr.io/pdp-connect/data-connect/core:$VERSION" >> .env &&
  docker compose up -d --wait postgres &&
  docker compose exec -T postgres pg_restore -U pdpp -d pdpp --exit-on-error < "$BACKUP"/database.dump &&
  docker compose run --rm --no-deps -T --user 0 --entrypoint tar core \
    -xzf - -C /var/lib/pdpp < "$BACKUP"/files.tgz &&
  docker compose run --rm -T core \
    node --import tsx reference-implementation/scripts/mark-storage-restored.ts &&
  docker compose up -d
```

The restore can run quietly for a long time. Wait for the commands to finish.
If the block stops halfway, run it again. It uses new names each time.
If space ran out, remove only unfinished volumes belonging
to the project named in "Restore project", after checking that no container uses
them. Keep the old project and its backup.
If only the final `docker compose up -d` fails because the port is in use, correct
`PDPP_WEB_PORT` and the matching origin in `.env`, then run `docker compose up -d`
again. Do not restore the data again.

The last command but one makes your computers send again what the backup does not hold:
[why](deploy/docker/README.md#after-you-restore-a-backup). If you go back to a version
before 0.10.0, leave it out: that version does not have it.
The names of the new volumes and of the network start with `pdpp-restored` and the date.
If your proxy runs in its own container, connect it to the new network. The updated
server's volumes stay until you delete them. Here too, app access and data that you
removed after the backup come back. Remove them again. Follow `docker compose logs -f core`,
then sign in, check **Settings > Troubleshooting**, and verify that your records are there.
See [verification](deploy/docker/README.md#verification).

#### Move a PostgreSQL 16 server to 18

New Compose installations explicitly choose PostgreSQL 18. Existing installations
without a PostgreSQL image setting stay on 16, which receives repairs through
November 2028. You do not need to move just to update DataConnect.

Do not point PostgreSQL 18 at a PostgreSQL 16 data volume. Stop Core and take
the backup above. Keep the old project and all its volumes. You need space for
the old data, the restored copy and the backup.

Follow the restore block above with a new project name and the current Core
version. Instead of copying the old `docker-compose.yml` from the backup,
use the current Compose file, which names the data path explicitly. Add
`PDPP_POSTGRES_IMAGE=pgvector/pgvector:pg18` to the new project's `.env`
before starting Postgres. Check the
restored server before sending new work to it. Run `mark-storage-restored` as
in the restore block. Keep the old project stopped while using the new one.

To go back soon after the move, stop the new project and start the untouched old
project with its original Compose file and settings. Run `mark-storage-restored`
there before starting Core. Records collected only on the new project are not
in the old one. If you need to take new records back, see the
[PostgreSQL migration notes](deploy/docker/README.md#moving-from-postgresql-16-to-18).

For what your server needs, your first data source, access over HTTPS or a PostgreSQL
setup, see the
[Docker deployment guide](deploy/docker/README.md).

## Connect an assistant

DataConnect works with assistants that can add an MCP server, such as ChatGPT, Claude,
Claude Code and Codex. In a team workspace, an admin may have to add it.

1. On Home, choose **Add a data source** and follow its steps to bring in your data.
2. Go to **Apps > Connect an app** and choose your assistant. Follow the steps
   to get an address it can reach. ChatGPT and Claude on the web need a public
   HTTPS address. The app can get one on a Mac or Linux, not on Windows yet; there,
   use Claude Code or Codex. On your own server, use [your domain and an HTTPS
   reverse proxy](deploy/docker/README.md#reverse-proxy) or [a tunnel you
   provide](deploy/docker/README.md#use-a-tunnel-for-remote-mcp-access).
3. Copy **Server address** into the assistant's custom connection settings.
   When it asks for access, choose what it may read and approve the request.
4. In a chat, select DataConnect and ask a question about the records you shared.

You can remove access in **Apps**. That stops future reads. The assistant can
keep any records it already read.

## Privacy

DataConnect stores records and connection details on its Personal Server.
Both stay on your computer when you use the desktop's local server.
Local collection works without a cloud account. Open **Settings > About > Privacy**
for details about storage, access and network connections.

## Build from source

Use this path if a binary is not available for your platform.

### Requirements

- Node.js 24.15.0 or later. Desktop release CI uses 24.24.0.
- Rust stable and the Tauri build prerequisites for your operating system.
- Internet access during setup to install dependencies.

### Run the development application

```bash
git clone https://github.com/PDP-Connect/data-connect.git
cd data-connect
corepack enable
pnpm install
pnpm run tauri:dev
```

`pnpm run tauri:dev` builds required local helper programs when needed.

### Create a package

```bash
pnpm run tauri:build
```

The command builds the frontend, the Personal Server, and the Playwright
runner. It creates Linux and macOS packages from a local checkout. Release CI
also builds the Windows NSIS installer.

## Try sample data

From the repository folder, run:

```bash
pnpm install
pnpm --dir apps/console run dev
```

Open <http://localhost:3000/?demo=calm>. The demo uses made-up data
and needs no account.

## Data sources

Choose **Add a data source** in DataConnect to see the services it can copy from, and
follow the steps for the one you pick. The connectors come from the
[PDP-Connect Data Connectors repository](https://github.com/PDP-Connect/data-connectors).

For a service that needs a browser, DataConnect uses Chrome or Edge if you have one of
them, and otherwise the Chromium that comes with the installer.

## Releasing

Use the release script to create releases:

```bash
pnpm run release:github --show-versions
pnpm run release:github --version X.Y.Z --dry-run
pnpm run release:github --version X.Y.Z
```

If AI helped with the release commit, run `pnpm run release:github --version X.Y.Z --assisted-by-ai`.

Do not create releases manually with `gh release create` or the GitHub UI. The
CI workflow checks that `tauri.conf.json` matches the release tag.

The release workflow publishes macOS DMGs, Linux `.deb` and AppImage files,
and Windows NSIS installers. It attests where the macOS builds came from so a
downstream signer can verify them. After publication, `pnpm run release:sign-macos vX.Y.Z`
adds the signed and notarized DMGs.

The workflow can also run without uploading artifacts to validate all platform
build legs.

## PDPP conformance

DataConnect's server follows the Personal Data Portability Protocol (PDPP). The public PDPP suite measures its authorization server and resource server on a throwaway copy. The [result](conformance/reports/assessment.md) shows what passes, what a named person answers for, and what is still open. You can [run it yourself](conformance/v3/README.md).

## License

[Apache License 2.0](LICENSE). See also [LEGAL.md](LEGAL.md).
