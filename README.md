# DataConnect

DataConnect copies data from supported services to your own computer or
server and asks your approval before an assistant such as ChatGPT or Claude
can read it.

Download it for Mac, Windows or Linux at [dataconnectapp.com](https://dataconnectapp.com).

## Download the desktop app

You need:

- A Mac with macOS 13.5 or later, a Windows computer (x64), or a Linux computer (x86-64).
  On a Mac, search by meaning may need macOS 14. On a Mac with an Intel chip it does
  not work; search by words does.
- Room for the download: about 290 MB for Windows, 430 to 460 MB for Linux and
  580 MB for a Mac.
- An assistant that can connect to it. [Which plans work](#connect-an-assistant)
  is worth a look first if you use ChatGPT or Claude.

Choose an installer from the [latest release](https://github.com/PDP-Connect/data-connect/releases/latest).

- On a Mac, open the file that ends in `aarch64_signed.dmg` for an Apple chip
  (M1 or later), or `x86_64_signed.dmg` for an Intel chip. Both are signed, and
  notarized by Apple. Move DataConnect to Applications.
- On Windows, run the `x64-setup.exe` installer. It is not signed yet, so Windows
  may warn you when you open it.
- On Linux, install the `amd64.deb` on Debian or Ubuntu, or use the `amd64.AppImage`.

If macOS blocks the app, you have a file without `_signed` in its name. Delete
that app and use the `_signed.dmg` file.
The signed files are added a little after a new version comes out.

Download a new installer when you want to update the app.

## Run on your own server

Run this on a Linux server with Docker. It makes DataConnect available on
that machine at port 7662.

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

On the Docker host, open <http://localhost:7662/setup>, enter the
`setupToken` from the logs and choose a password. Press Ctrl+C to stop
following the logs. Your data stays in the `pdpp_data` volume.

### Update your server

These steps are for the command above. If you installed with Docker Compose, use
[the Compose steps](#update-a-docker-compose-server).

Allow time for this. The server is off while the backup runs, and the backup needs
free disk space, up to about the size of your data. Read the
[release notes](https://github.com/PDP-Connect/data-connect/releases) of the new version
first: they say if there is something to do before you update.

1. Note the version you have and the volume that holds your data. You need both:

   ```sh
   docker inspect pdpp --format 'version {{index .Config.Labels "org.opencontainers.image.version"}}, volume {{range .Mounts}}{{if eq .Destination "/var/lib/pdpp"}}{{.Name}}{{end}}{{end}}'
   ```

2. Stop the server and save a backup. It contains the key that protects your saved
   sign-ins, so keep it private:

   ```sh
   BACKUP=pdpp-backup-$(date +%Y%m%d-%H%M%S).tgz
   docker stop pdpp &&
     (umask 077 && docker run --rm --entrypoint tar --volumes-from pdpp:ro \
       "$(docker inspect pdpp --format '{{.Image}}')" -czf - -C /var/lib/pdpp . > "$BACKUP") &&
     echo "Backup saved: $BACKUP"
   ```

   Continue only if you see "Backup saved". If you don't, or if you only want a backup,
   `docker start pdpp` starts the server again as it was. Copy the backup to another
   computer too: [why, and how to move there](deploy/docker/README.md#back-up-regularly).

3. Get the newest version and remove the old container:

   ```sh
   docker pull ghcr.io/pdp-connect/data-connect/core:latest && docker rm pdpp
   ```

   Then run the `docker run` command above again, with the volume you noted and any
   settings you added yourself. Your data stays in that volume.

**To go back**, restore the backup into a new volume. An older version cannot safely use
data that a newer one has opened. Change the first two lines to your backup and the
version you noted:

```sh
BACKUP=pdpp-backup-20261224-201500.tgz
VERSION=0.10.0
VOLUME=pdpp_restored_$(date +%Y%m%d_%H%M%S)
IMAGE=ghcr.io/pdp-connect/data-connect/core:$VERSION
docker run --rm -i --user 0 --entrypoint tar -v "$VOLUME":/var/lib/pdpp \
  "$IMAGE" -xzf - -C /var/lib/pdpp < "$BACKUP" &&
  docker run --rm -v "$VOLUME":/var/lib/pdpp "$IMAGE" \
    node --import tsx reference-implementation/scripts/mark-storage-restored.ts \
    --db /var/lib/pdpp/pdpp.sqlite &&
  { docker rm -f pdpp; echo "Restored into the volume $VOLUME"; }
```

The second command makes your computers send again what the backup does not hold. Don't
start the server without it: [why](deploy/docker/README.md#after-you-restore-a-backup).
If you set `PDPP_DATABASE_ENCRYPTION_KEY` for your server, add it to the second command
with `-e` too. If you go back to a version before 0.10.0, leave the second command out:
that version does not have it.

If this stops halfway, run the whole block again: it uses a new volume each time.

When you see "Restored into the volume", run the `docker run` command above with that
volume instead of `pdpp_data`, the version you noted instead of `latest` (for example
`core:0.10.0`), and any settings you added yourself. The volume of the updated server
stays until you delete it.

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
   docker compose stop core &&
     (umask 077 && mkdir "$BACKUP" && cp .env docker-compose.yml "$BACKUP"/ &&
       docker compose exec -T postgres pg_dump -U pdpp -Fc pdpp > "$BACKUP"/database.dump &&
       docker compose run --rm --no-deps -T --entrypoint tar core \
         -czf - -C /var/lib/pdpp . > "$BACKUP"/files.tgz) &&
     echo "Backup saved: $BACKUP"
   ```

   Continue only if you see "Backup saved". If you don't, or if you only want a backup,
   `docker compose start core` starts the server again as it was. Copy the folder to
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

**To go back**, restore the backup into new volumes. Change the first two lines to your
backup and the version you noted:

```sh
BACKUP=pdpp-backup-20261224-201500
VERSION=0.10.0
PROJECT=pdpp-restored-$(date +%Y%m%d-%H%M%S)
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

If this stops halfway, run the whole block again: it uses new names each time.

The last command but one makes your computers send again what the backup does not hold:
[why](deploy/docker/README.md#after-you-restore-a-backup). If you go back to a version
before 0.10.0, leave it out: that version does not have it.
The names of the new volumes and of the network start with `pdpp-restored` and the date.
If your proxy runs in its own container, connect it to the new network. The updated
server's volumes stay until you delete them. Here too, app access and data that you
removed after the backup come back: remove them again.

For what your server needs, your first data source, access over HTTPS or a PostgreSQL
setup, see the
[Docker deployment guide](deploy/docker/README.md).

## Connect an assistant

Check first that your assistant can add a server of your own:

- **Claude:** Free, Pro, Max, Ultra, Team and Enterprise plans. Free allows one.
  On Team and Enterprise an owner may have to add it
  ([Claude's help page](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)).
- **ChatGPT:** Business, Enterprise and Edu plans, on the web. An admin or owner
  may have to add it. OpenAI's help page does not name Free, Go, Plus or Pro
  ([OpenAI's help page](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)).
- **Claude Code and Codex:** on the same computer as DataConnect. No public
  address is needed.

We have not yet tested the full setup with ChatGPT.

1. On Home, choose **Add a data source** and follow its steps to bring in your data.
2. Go to **Apps > Connect an app** and choose your assistant. Follow the steps
   to get an address it can reach. ChatGPT and Claude on the web need a public
   HTTPS address. On your own server, you set up that address yourself and start the
   container again with new settings: [the steps](deploy/docker/README.md#use-a-tunnel-for-remote-mcp-access).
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
- Internet access during setup to install dependencies and resolve bundled
  connectors when they are absent.

### Run the development application

```bash
git clone https://github.com/PDP-Connect/data-connect.git
cd data-connect
corepack enable
pnpm install
pnpm run tauri:dev
```

`pnpm run tauri:dev` builds required local helper programs when needed. It also
resolves the bundled connectors from the signed connector index when they are
not already present.

### Create a package

```bash
pnpm run tauri:build
```

The command builds the frontend, the Personal Server, and the Playwright
runner. It creates Linux and macOS packages from a local checkout. Release CI
also builds the Windows NSIS installer.

Treat local build output as a development build. Do not treat it as a signed
public release.

## Try sample data

From the repository folder, run:

```bash
pnpm install
pnpm --dir apps/console run dev
```

Open <http://localhost:3000/?demo=calm>. This development-only demo uses
fictional sample data. It does not need an account or a Personal Server.

## Browser Requirements

DataConnect uses browser automation for legacy connectors and for browser-based
PDPP collection profiles.

1. If you installed Chrome or Edge, DataConnect can use that browser.
2. If no supported system browser is found, DataConnect can use the Chromium
   build bundled with the installer.
3. For local builds without bundled Chromium, DataConnect provisions Chromium at
   runtime when needed.

DataConnect stores the downloaded browser in `~/.dataconnect/browsers/`. It
persists across app updates.

## Data sources

### GitHub PDPP Collection Profile

GitHub is a PDPP-native collection path. DataConnect prefers this path when the
GitHub PDPP connector is available. It collects GitHub profile, repositories,
stars, issues, pull requests, and gists through the PDPP Collection Profile
protocol.

To collect GitHub data:

1. Select **GitHub** on the Home page.
2. Enter a GitHub personal access token when DataConnect requests one.
3. Give the token the GitHub permissions needed for the data that you want to
   collect.
4. Select **Start import**.

The desktop app uses the token for that import only and does not save it. A
Personal Server can store the token encrypted so it can collect again later.
Use a token that you can revoke in GitHub if you no longer want to use it.

### ChatGPT PDPP Collection Profile

ChatGPT is also available as a PDPP Collection Profile. It uses a browser
session to collect conversations, messages, memories, custom GPTs, custom
instructions, and shared conversations.

To collect ChatGPT data:

1. Select **ChatGPT** on the Home page.
2. Enter your ChatGPT sign-in details when DataConnect requests them.
3. Complete any browser sign-in or verification step.
4. Select **Start import**.

### Legacy browser connectors

DataConnect keeps its Playwright-based legacy connectors. They automate export
flows in a browser and write exports to local disk. The bundled legacy
connectors currently cover ChatGPT, Claude, GitHub, H-E-B, Instagram,
Instagram Ads, LinkedIn, Oura, Shop, Spotify, Whole Foods Market, and YouTube.

These connectors depend on the website and export process of each service. A
service can change that process without notice. A connector can therefore fail
or collect less data than expected.

The [PDP-Connect Data Connectors repository](https://github.com/PDP-Connect/data-connectors)
contains the connector artifacts and their signed index.

## Use Timeline locally

Timeline gives a chronological view of records from connected sources. The
current Timeline reads verified GitHub records from your local Personal Server.

1. Collect GitHub data with the GitHub PDPP Collection Profile.
2. Open **Apps > Timeline**.
3. Select **Review local Timeline access**.
4. Review the requested GitHub streams, access mode, retention, and expiry.
5. Select **Approve local Timeline access**.
6. View the Timeline.

The approval applies only to the local Personal Server on that device.
Timeline access expires after its issued lifetime, which is eight hours by
default.

To stop Timeline access, select **Revoke Timeline access** in Timeline. The
app revokes the local approval and returns you to the consent screen.

## Connector management

Connector versions use two pinned files: `connectors/connector-dependencies.json`
and `connectors/lock.json`.

```bash
pnpm run connectors:resolve
pnpm run connectors:check
```

`connectors:resolve` resolves the pinned versions from the signed connector
index and updates the bundled connector tree. `connectors:check` verifies the
lockfile and the integrity of each recorded profile, entrypoint, and provenance
file without changing them. It does not attest to auxiliary files that are not
part of those lock entries.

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
downstream signer can verify them. Once signing is configured, a successful
signing run adds signed and notarized DMGs after publication.

The workflow can also run without uploading artifacts to validate all platform
build legs.

## PDPP conformance

DataConnect's server follows the Personal Data Portability Protocol (PDPP). The public PDPP suite measures its authorization server and resource server on a throwaway copy. The [result](conformance/reports/assessment.md) shows what passes, what a named person answers for, and what is still open. You can [run it yourself](conformance/v3/README.md).

## Not supported yet

- Timeline data from sources other than verified GitHub PDPP records.
- A guarantee that every legacy connector works with every account, browser, or
  service change.

## License

DataConnect uses the Apache License 2.0. See [LICENSE](LICENSE) for details.
This software is open-source utility software. It is not a managed or hosted
service. See [LEGAL.md](LEGAL.md) for legal disclaimers and responsibility
information.
