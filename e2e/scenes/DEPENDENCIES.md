# What a world depends on

Every outside dependency that the reference server and the console reach at run time, where it
is made, the seam that lets a stand-in in, the stand-in today, its dials, and which of the
owner's Settings findings (K14-K20, 2026-11-28) it explains. Read from the composition root
(`reference-implementation/server/index.ts`, `startServer` and `ServerOpts`), the environment
variables the server and console read, and the console's own outbound calls.

**Rule: the lowest seam that removes the network.** The more of the server's own code runs, the
more a world is worth. For each dependency the question was: can the stand-in sit one level lower
than today (keep the real service, replace only its network call)?

## The table

| # | Dependency | Made in | Seam | Stand-in | Dial (values) | Explains |
|---|---|---|---|---|---|---|
| 1 | **Connector registry** (ghcr.io: signed catalogue, artifact downloads, latest manifest) | `createConnectorInstallService` in `startServer`; the network calls are in the pinned installer core (`@opendatalabs/data-connectors-tools/installer-core`) | **Added:** `startSceneServer` (`reference-implementation/test/helpers/world-seams.ts`) passes registry dependencies as an explicit second argument to `startServer`. The shipped entry supplies none and cannot import the scene module. The scene entry also refuses production and requires `PDPP_SCENE_WORLD=1`. It fills the service's existing test seams `catalogLoader` and `installArtifact`, and a new `fetchCatalogManifest` | `world/registry.ts`: the 69 shipped manifests at the versions the world publishes; writes the on-disk layout the core would leave after verifying. **The real install service runs** (catalogue checks, rollback floor, kept copy, locks, staging, activation, manifest registration, uninstall). **The core's signature, digest and provenance verification does not run** (see below) | `catalogue` = `ok`, `down`, `slow` (15 s, past the 12 s fallback wait), `refuses` (tampered catalogue), `denied` (HTTP 403), `install-fails` (catalogue answers, download does not) | K14, K15, K18 (registered manifests come from installs) |
| 2 | **Connector programs** (a child process per run; inside it, the provider's site) | the controller; `resolveActiveInstallFirstConnectorPath` runs an installed connector's own entrypoint first | `connectorPathResolver` (existing) for uninstalled connectors; the installed entrypoint for installed ones | `scene-connector.mjs` replays the scene's scripted protocol messages. **Now one level lower for installed connectors:** the world's artifact entrypoint is the scene connector, so the run takes the product's installed-artifact path | per run, by the scene's `Script` (a failed `DONE`, a held run, an interaction) | none of K14-K20 |
| 3 | **Provider check of a typed sign-in** (GitHub `/user`, Gmail IMAP) | `buildStaticSecretCredentialProber` | `staticSecretCredentialProber` (existing); lower: its `createLiveCredentialProbeTransport` | **Moved one level lower:** the product's own `probeCredential` runs; `world/provider.ts` replaces only the transport | `provider` = `ok`, `rejects` (HTTP 401 / IMAP auth failure), `down` | none |
| 4 | **Remote browser** (browser surface allocator, CDP stream) | `PDPP_NEKO_*` env, `browserSurfaceAllocator` and friends in `ServerOpts`; the connector registers a CDP address per run | the CDP address (existing) | `fake-cdp.ts` (WebSocket CDP, still pictures). Already at the network edge | `browser` = `ok`, `down` (new connections dropped and open ones ended: a browser lost mid sign-in). The surface manager's HTTP check (`PDPP_NEKO_CDP_HTTP_URL`) has no stand-in | none |
| 5 | **Shared sign-in apps** (OAuth providers: authorization, token, user-info endpoints) | `buildGenericProviderAuthExchanger` -> per-connector adapters from the connector package | `providerAuthExchanger` (existing; whole exchanger). No seam lower than that without editing the adapter loader | none | `signInApp` = `absent` | K18 in part: the Sign-in apps page reads registered manifests (row 1), not this |
| 6 | **Search by meaning**: model download (Hugging Face through Transformers.js) and the local transformer child process | `resolveSemanticBackendFromEnv` in `startServer` | env `PDPP_SEMANTIC_EMBEDDING_BACKEND`, `PDPP_EMBEDDING_DOWNLOAD_ALLOWED`, `PDPP_EMBEDDING_CACHE_DIR` (existing) | the product's stub backend (`ok`); for `model-missing` the **real local backend** with an empty cache and downloads refused | `search` = `ok`, `off`, `model-missing` (boot) | K16 |
| 7 | **Storage and search index** (SQLite, FTS and vector index, disk headroom) | `PDPP_DB_PATH`, `PDPP_DATA_DIR`; index state from `computeIndexState`, headroom from `statfs` | env (existing). No seam for disk size | real, in the world's scratch directory | `disk` = `real` | K16 (the index state is derived from row 6) |
| 8 | **Clock** | `Date` in every process | `clock.mjs` preload, `SCENE_CLOCK_FILE` (existing) | scene clock | `clock` = `scene` (moved by `clock` steps) | none |
| 9 | **Who keeps the owner password** (the install's environment, or the desktop app's keychain) | `ownerPasswordManagedByDesktop()`; console `loadOwnerPasswordSource` asks `GET /owner/password` | env `PDPP_OWNER_PASSWORD`, `PDPP_OWNER_PASSWORD_SOURCE`, `PDPP_MANAGED_DESKTOP_HOST`; the desktop's "owner chose it" marker file | the environment the desktop would set; for `desktop-chosen` the marker the desktop writes | `password` = `env`, `desktop`, `desktop-chosen` (boot) | K17 |
| 10 | **The desktop app's background service** (remote-access host, start at login, recovery code reveal, native password window) | desktop supervisor (`src-tauri`), reachability in `startServer`, `PDPP_OWNER_CREDENTIAL_REVEAL_PROOF` | `reachability` option (existing; a whole service) | `world/desktop-service.ts`: the window proof cookie, the autostart state file the desktop reports, and answers to autostart change commands (the recovery code itself is the server's export, so no stand-in answers it; remote access stays row 11) | `desktopService` = `absent`, `present` (boot) | K17 (with `password=desktop` the change happens only in the desktop window) |
| 11 | **Remote access providers** (Gozar runtime modules: tunnels, DNS) | `createReachabilityService` (`server/reachability/factory.ts`) | `runtimeModules` of `createGozar` (existing, inside the service of row 10) | none | `remoteAccess` = `absent` | none |
| 12 | **Push notifications** (Web Push endpoints) | `web-push-notifications.ts`; VAPID keys from `PDPP_WEB_PUSH_VAPID_*` | `webPushConfig`, `webPushSubscriptionStore` (existing); the `web-push` sender has no seam | none | `push` = `unconfigured` | none |
| 13 | **Another computer that pairs** (the desktop app redeeming a pairing code) | `owner-desktop-pairing.ts` (codes in memory) | none needed: creating a code is local; redeeming is an HTTP call a world could make | none | `pairedComputer` = `none` | K19, K20 are about the look of the pairing section, which needs no stand-in |
| 14 | **Apps' own servers** (client metadata documents, client logos, webhook delivery to apps) | `cimdFetchDependencies`, `clientLogoFetchDependencies`, client event delivery worker | the first two are `ServerOpts` (existing); `startClientEventDeliveryWorker` | none: scenes register apps dynamically, with no logo and no webhook | not a dial yet | none |
| 15 | **Collectors on other devices** (device exporters posting records) | device ingest routes | HTTP: a world could post as a device | none | not a dial yet | none |
| 16 | **Provider webhooks into the server** | `PDPP_SOURCE_WEBHOOK_SECRETS` | HTTP | none | not a dial yet | none |
| 17 | **The console's own** reads of the server | `PDPP_AS_URL`, `PDPP_RS_URL` | delay proxies in `stack.ts` (existing, for `--loading`) | the real server | none | none |
| 18 | **The computer the desktop app runs on** | `process.platform` in the console (`canAddToClaudeApp`) | env `PDPP_DESKTOP_PLATFORM` | the name a Mac gives | `computer` = `this`, `mac` | none |

Not dependencies (checked): pairwise identity keys, provider app config, owner sessions and
tokens are the server's own stores. The "See the latest version" link in Settings is a
navigation, not a fetch.

## Decisions on level

- **Registry (row 1): one level lower, done, and it replaces verification, not only transport.**
  Before, a fixture replaced the whole install service and refused install, update and uninstall. Now
  the real service runs (catalogue entry checks, rollback floor, kept copy, locks, staging, on-disk
  checks, activation, registration, uninstall) and the three registry calls are answered by the world.
  Those three calls are where the pinned installer core checks signatures, digests, the catalogue's
  layer and schema, the signed source declaration, versions and archive contents: in a world **none of
  that verification runs**. States no world reaches yet: **a release that fails verification** (bad
  signature, digest or size mismatch, invalid catalogue shape, missing or mismatched source
  declaration, wrong version, unsafe archive) and a catalogue rollback the core itself would refuse.
  The world's artifacts carry no signed source-declaration sidecar, so registration treats every
  world install as legacy-shaped (`sourceDeclarationVerified` false): an identity move a verified
  declaration would permit is refused in a world. Reaching these needs locally signed artifacts and a
  stand-in below the core (its transport), not above it. The proof that the stand-in fails like the real registry is that the server's own
  `isRegistryUnreachable` classifies each dial as the real errors are classified
  (`e2e/scenes/world.test.ts`), and the page text shows the owner's exact K14 words.
- **Connector runs (row 2): one level lower for installed connectors.** The installed artifact's
  entrypoint is the scene connector, so a run of an installed connector goes through the product's
  installed-artifact path.
- **Typed sign-in checks (row 3): one level lower, done.**
- **Remote browser (row 4): already at the network edge.** Dial added.
- **Search (row 6): the real local backend for `model-missing`.** Lower than a stub; it reaches the
  state an install with no model on disk reaches.
- **Row 10 in part: the desktop service stand-in** answers only what Settings' "This computer"
  and "Recovery code" rows read (window proof, autostart report and commands); the remote-access
  host is still row 11. **Rows 5, 11-16: no stand-in in this build.** Each needs a stand-in of a
  whole service (Gozar, Web Push, an OAuth provider). What would make each reachable is in
  `~/.tmp/dc-design/world/A/REPORT.md`.

## Where the seams are (all of them)

1. `reference-implementation/test/helpers/world-seams.ts`: `WorldSeams.connectorRegistry`, passed only by the scene entry through
   `startServer`’s explicit dependency parameter to the install service. No shipped import reaches this module.
   The tool also refuses production and requires `PDPP_SCENE_WORLD=1`.
2. `reference-implementation/server/connector-install/index.ts`: `fetchCatalogManifest` option (beside
   the existing `catalogLoader` and `installArtifact` test seams); `InstallArtifact` exported.

Everything else uses seams the server already had.
