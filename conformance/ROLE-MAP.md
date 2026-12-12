# DataConnect: PDPP role map

## Deployed entry

Docs read: `README.md:26-60` ("Run on your own server", "Connect an assistant"), `deploy/docker/README.md:12-91`
(Core image: console on port 3000 fronting the AS/RS; owner password by the `/setup` wizard or
`PDPP_OWNER_PASSWORD`), `reference-implementation/README.md:18-31, 88-150, 453-479`.

**How a client is registered and reaches authorization.** A public client self-registers at `POST /oauth/register`
with no initial access token; that is the default (`reference-implementation/README.md:97-101`,
`server/routes/as-dcr.ts:259`; `PDPP_DCR_INITIAL_ACCESS_TOKENS` only restricts callers that send a bearer). It then
sends the owner's browser to `GET /oauth/authorize` with `client_id`, `redirect_uri`, `response_type=code`, PKCE
`S256` and `state` (`server/routes/as-authorize.ts:1779-1790`; metadata advertises the endpoint, `code` and `S256`:
`operations/as-authorization-server-metadata/index.ts:77,79,105`). With `authorization_details` the AS stages the
PKCE code request and redirects to its consent page (`as-authorize.ts:749-799`); without them it opens the
console's source picker (`as-authorize.ts:1815-1850`). This is the "Connect an assistant" path of `README.md:44-55`.
Other deployed entries exist and are not measured here: PAR alone (`POST /oauth/par`, `server/routes/as-par.ts:92`;
the AS stages it, but a PAR-only client gets its token through the consent page's exchange code,
`as-consent.ts:320-330, 1070-1090`), the CLI's agent-connect (`vendor/cli/src/connect/flow.ts:150-200`), and the
device flow for owner agents (`server/routes/as-oauth.ts:223`).

**How the owner's consent step is completed on screen.** Every owner page needs the owner's session: an HTML request
without one is redirected to `/owner/login` (`reference-implementation/README.md:461-473`); the owner signs in with
the password (`server/owner-auth.ts:389-402` form, `:1923` handler; CSRF field `_csrf`, `server/owner-csrf.ts:37`).
The consent page is `GET /consent?request_uri=...` (`as-consent.ts:774`): the owner allows the request
(`/consent/review`, `:813`), sees the final review, and confirms (`/consent/approve`, `:919`), or refuses
(`/consent/deny`, `:983`). Selectors: `owner-review.browser.json`.

**How the grant or token reaches the client.** On approval the AS redirects the browser to the client's
`redirect_uri` with `code`, `state` and `iss` (`as-consent.ts:283-302`); the client redeems the code with its PKCE
verifier at `POST /oauth/token` (`grant_type=authorization_code`, `server/routes/as-oauth.ts:411,447`) and receives
the access token with its `authorization_details`.

**Does this kit enter another way?** The first draft did, and was switched before any run: it booted with no owner
password (no deployed setup runs so) and registered clients behind an initial access token. Now the launcher boots in
the deployed posture (owner password set, the documented scripted alternative to `/setup`,
`deploy/docker/README.md:88-91`; public registration). The kit mints no client grant: every grant must come from the
authorization-code entry above, driven by the suite through the on-screen script, which the suite cannot do yet (gap
G3, G10 in README.md), so the grant cases are Not run. The launcher obtains the owner's bearer for loading fixtures and for owner reads, through the deployed owner-agent entry: the owner signs in with the
password and approves a device code on the device page (`as-device-ui.ts:590`), the same requests those pages send.
Limit: the run starts the server without the console. In the Core image the console fronts these same AS routes
(`apps/console/src/app/oauth/[...path]/route.ts`); the console-rendered picker path (no `authorization_details`) is
not measured.

Product source for every DataConnect citation here and in the kit config is `PDPP_PRODUCT_COMMIT` in
`suite.env` (`a08082af786a925b5d6e6de7af79af7888a2eec9`). The product diff from
`4fb8048af78d2c3b5561e4ba196ef75282b18b1f` to that pin is empty
(`git diff --exit-code <old> <pin> -- . ':(exclude)conformance'`), so the file locations still apply.
Suite citations use `PDPP_SUITE_COMMIT` from the same file. The suite's Core roles are
`authorization-server`, `resource-server` and `client` (`src/requirements/catalog.ts:18`); the other actors
(collection runtime, publishers) have no admissions role.

| Role | Played by | Code that proves it | Throwaway instance on fixtures, no live account? | Path in this kit |
| --- | --- | --- | --- | --- |
| Authorization server | `reference-implementation/server` (also inside the desktop app and the Core image) | AS metadata `routes/root-and-discovery.ts:141`; metadata contents `operations/as-authorization-server-metadata/index.ts:74-108`; client registration `routes/as-dcr.ts:259`; PAR `routes/as-par.ts:92`; authorize `routes/as-authorize.ts:1779`; owner consent `routes/as-consent.ts:774` (page), `:813` (review), `:919` (approve), `:983` (deny); token `routes/as-oauth.ts:447`; introspection `routes/as-oauth.ts:520`; device flow `routes/as-oauth.ts:223`, `routes/as-device-ui.ts:590`; grant end `routes/as-grant-revoke.ts:208` | **Yes.** `server/index.ts` starts from env only (`:1297-1298` ports, `:1319` SQLite path, `:1231-1232` introspection credential, `:1327-1328` registration token, `:12402` entry). The owner password is an env setting (`server/index.ts:3836-3851`), the documented scripted alternative to the `/setup` wizard (`deploy/docker/README.md:88-91`). No external sign-in, no source account. | Throwaway: `launch` (contract 3.1). Section 6 does not apply. |
| Resource server | same server, RS port | RS metadata `routes/root-and-discovery.ts:325`; stream list `routes/rs-read.ts:1785`; stream `:1870`; records `:2231`; blobs `:3213`; record writes `routes/rs-mutation.ts:961,1055`; owner ingest `routes/rs-mutation.ts:1167`; version negotiation `server/index.ts:7886-7897` | **Yes**, same process. Records arrive through the owner's ordinary routes, with the owner's bearer from the deployed owner-agent entry: `POST /connectors` (`routes/as-polyfill-connectors.ts:124`) and `POST /v1/ingest/:stream`. | Throwaway: `launch up --fixtures`. Section 6 does not apply. |
| Client | `@pdpp/cli` (`reference-implementation/vendor/cli`, README.md:10-22: discover, self-register, browser owner approval, scoped read) and `@pdpp/mcp-server` (`vendor/mcp-server/README.md:4-8,42`) | as cited | **Yes in principle**: a client runs against the suite's own fixture AS and RS, so no product server is needed. **Not measured here**: the contract drives a client only through browser tasks (`app.browser.json`, contract 3.3 `app-driver`); a command-line client has no page to drive, and the suite has no command-runner form. Gap G8. | Not run (plan count only). Section 6 does not apply; the gap is a suite control. |
| Collection runtime (not a Core admissions role) | in-server runtime; `@pdpp/local-collector` (`packages/local-collector/README.md:61,94`) | as cited | Partly: local-collector fetches signed connector artifacts from a registry over the network and reads device files. | Out of scope: no admissions role. |
| Source declaration / profile / specification / report publisher, registry maintainer | none found | the connector manifests are product configuration served nested; no published declaration endpoint | n/a | Out of scope. |

## Deployment settings and fixture limits

| Setting | Launch posture and source | Records that could see a difference |
| --- | --- | --- |
| `PDPP_RS_INTROSPECTION_CLIENT_ID` and `PDPP_RS_INTROSPECTION_CLIENT_SECRET` | The server and reference CLI accept operator-supplied values (`reference-implementation/server/index.ts:1231-1238`, `reference-implementation/cli/commands/auth.ts:70-75`). The shipped Compose service environment leaves them unset (`deploy/docker/docker-compose.yml:36-98`). The launcher and adapter supply no pair. | The suite reported Not run for separated introspection on AS records `7.2-5`, `8.3-3` through `8.3-6`, `8.15-10` and RS records `7.4-6`, `7.7-2`, `8.3-10`, `8.3-16` (see the retained assessment in [MEASURED.md](MEASURED.md)). The pinned suite treats introspection authentication refusal without a local fallback as missing evidence (`packages/conformance-suite/src/tests/authorization-server.ts:141-159`). |
| `PDPP_EMBEDDING_DOWNLOAD_ALLOWED=0` | Documented lexical-only deployment option (`deploy/docker/docker-compose.yml:65-68`, `reference-implementation/README.md:799-801`). | The pinned suite has no Core AS/RS record that calls the optional `/v1/search/semantic` endpoint or evaluates the embedding cache. |
| `PDPP_SEMANTIC_EMBEDDING_BACKEND=local` | Uses the documented operational default in place of the deterministic test stub (`reference-implementation/README.md:366-384,393`). | The same optional semantic endpoint and diagnostics fall outside the scored Core records. |
| `PDPP_SKIP_AUTO_SCHEDULE_ENROLLMENT` | Unset. The switch skips boot enrollment (`reference-implementation/server/index.ts:10540`), and the repository enables it in CI jobs (`.github/workflows/reference-implementation.yml:358,368`). | This can change scheduled publication and freshness. The run loads fixtures through owner ingest and does not drive a collection scheduler, so no scored record depends on auto-enrollment. |

## Consequence for the run

Both measured roles run on a throwaway instance with fixtures only; the likeliest-wrong assumption of the brief
(that DataConnect cannot start without a live account or external sign-in) is false for the server. The kit therefore
uses the launcher path, not ADAPTER-CONTRACT.md section 6. What limits the measurement is the suite side: today's CLI
reads a thin kit only through its generic HTTP target, which supplies none of the case families (README.md, "Gaps").
