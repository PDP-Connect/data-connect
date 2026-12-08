# Target plan: Data Connect (authorization server and resource server)

Product: Data Connect's server (`reference-implementation/server` in this repository, a directory name
kept from its history), pinned at `59a3fb480e` by `DATA_CONNECT_COMMIT` in `../suite.env`. PDPP has no
reference implementation: Data Connect is a product under assessment, not the definition of PDPP. A
product Fail is a correct result. No product code changes; no case changes.

Roles claimed: `authorization-server`, `resource-server`. Role records of other actors are out of
scope for this target:

| Family                       | Records' role                         | Scope for this target                                                                    |
| ---------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `authorization` (46 cases)   | authorization-server                  | in scope                                                                                 |
| `tokens` (11 cases)          | authorization-server, resource-server | in scope                                                                                 |
| `resources` (29 cases)       | resource-server                       | in scope                                                                                 |
| `heldData` (123 cases)       | client                                | out of scope: data-connect claims no client role                                         |
| `sourceArtifacts` (18 cases) | source-declaration                    | out of scope: an external actor's artifact, assessed only when its publisher supplies it |

`DataConnectAdapter` (`src/data-connect-adapter.ts`) drives the product's routes for the legacy cases
and holds no families. The suite's CLI loads `src/data-connect-target.ts` with `--target`; its default
export reads the per-run configuration the launcher writes and wraps the adapter with
`withDataConnectFamilies`: `setup()` also starts the families built by `src/data-connect-families.ts`
from the same config, and `teardown()` stops them. There is no second adapter.

## Routes and owner hooks the product has

Read from `reference-implementation/server/routes/*` at the pin.

| Need                | Product route                                                                        | Notes                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| AS metadata         | `GET /.well-known/oauth-authorization-server`                                        | issuer and endpoints follow the request origin                                                                   |
| Client registration | `POST /oauth/register` (RFC 7591, initial access token)                              | adapter already uses it                                                                                          |
| PAR                 | `POST /oauth/par`                                                                    | answers 201 `request_uri`, `authorization_url`, `expires_in`                                                     |
| Authorize           | `GET /oauth/authorize`                                                               | PKCE and `authorization_details` on this leg; 302 to the owner consent location                                  |
| Owner review        | `POST /consent/review` `{request_uri, subject_id}`                                   | open-owner mode (no password) accepts `subject_id`; JSON artifact `approval_review` + `approval_review_revision` |
| Owner decision      | `POST /consent/approve`, `POST /consent/deny`                                        | approve answers 302 with `code`                                                                                  |
| Token               | `POST /oauth/token`                                                                  |                                                                                                                  |
| Introspection       | `POST /introspect`                                                                   | needs the pinned caller credentials                                                                              |
| Owner token         | device flow (`/oauth/device_authorization`, `/device/approve`, `/oauth/token`)       | adapter already mints one                                                                                        |
| Owner revoke        | `POST /grants/:id/revoke`                                                            | no disposition member                                                                                            |
| Owner data writes   | `POST /v1/ingest/:stream` (NDJSON `RECORD`, `op:"delete"` removes), `POST /v1/blobs` | owner bearer                                                                                                     |
| Register a source   | `POST /connectors` (manifest)                                                        | the only onboarding route                                                                                        |
| Second instance     | `POST /_ref/connectors/:id/draft-connection`                                         | static-secret connectors only; needs the credential key the boot script sets                                     |
| Reads               | `GET /v1/streams/...`, `/v1/blobs/...` on the RS                                     |                                                                                                                  |

Instance handles are assigned by the product; the caller cannot choose them.

## Controls per family

### resources (RS)

| Control                                            | Supplied by                                                                                                                | Missing input                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `fixture`, `resource`, `queryBase`, `protectedUrl` | RS URLs (through the relay, below), declared fixture                                                                       |                                                                    |
| `grant(streams)`                                   | PAR with `authorization_details` (fields, `instance_ids`, `resources`, `time_range`), consent review, approve, code redeem |                                                                    |
| `ownerToken`                                       | device flow                                                                                                                |                                                                    |
| `controls.write` upsert / patch / remove           | owner ingest (patch reads the record then upserts it; remove is `op:"delete"`)                                             |                                                                    |
| `introspection`, `openSeparatedResources`          | the introspection recorder (below) and the relay's protected-request log                                                   | binding, owner-subject and grant-version answer changes            |
| `advanceTo`, `crash`, `restart`                    | none                                                                                                                       | no clock, crash or restart hook (no case in this family uses them) |

Two arrangement facts shape the adapter.

1. The cases read the stand-in's cast (`resourceData`, via `ResourcesFamily.fixture.cast`): its
   streams, records and fixed instance handles (`inst-a`, `inst-b`). The adapter registers a source
   with the cast's streams, opens two connections, and seeds the cast's records. The product assigns
   its own instance handles and takes no handle from a caller, so the cast's instance names cannot
   be the product's. A local relay in front of the RS maps those two names to the product's handles
   in requests and back in responses (JSON and headers only; blob bytes are untouched). The report
   says so under the family's limits. Every other name in the cast (streams, record keys, titles) is
   the product's own once seeded.
2. The cases mutate the store (remove, patch, add), so each case runs on a fresh source and two new
   connections. FamilyControls has no reset hook, but a run asks the adapter for the `resources`
   family once per case, so that property is a getter that starts a new source. The source builds on
   the case's first use (a grant, a write, or any request through the relay).

### tokens (AS + RS)

| Control                                   | Supplied by                                                            | Missing input                       |
| ----------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------- |
| `client`, `metadataUrl`, `ordinaryDetail` | registered public client, AS metadata, github `repositories` selection |                                     |
| `introspect`                              | `POST /introspect` with the pinned credentials                         |                                     |
| `read`                                    | `GET /v1/streams/repositories/records` with `PDPP-Version: 0.1`        |                                     |
| `controls.endGrant(id,"keep")`            | owner `POST /grants/:id/revoke`                                        |                                     |
| `controls.endGrant(id,"delete")`          | none                                                                   | revoke carries no erase disposition |
| `advanceTo`                               | none                                                                   | no controllable clock               |
| `crashAfterNextRevocation`, `restart`     | none                                                                   | no interruption or restart hook     |

Token cases start with a direct OAuth authorization request. The adapter finalizes and approves
the pending review for the seeded owner and returns the actual callback. The cases validate its state
and redeem the code with their PKCE verifier. Cases that need the owner to choose a grant expiry
remain Not verified because this approval path offers no such control. The authorization family
assesses the advertised PAR endpoint separately.

### authorization (AS)

| Control                                                                                                                               | Supplied by                                                                               | Missing input                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`, `otherClient`, `metadataUrl`, `request`                                                                                     | two registered clients, AS metadata, plain HTTP to the AS                                 |                                                                                                                                                                                                                                             |
| `review(location, choice)`                                                                                                            | consent review artifact mapped to `AuthorizationReviewTerms`; `finish` approves or denies | the artifact carries no rendered presentation (claim treatment, disclosure statements, trust indicator, requester label), so those terms stay unobservable; owner `choice` (expiry, language, stream narrowing) is not offered by the route |
| `introspect`                                                                                                                          | `POST /introspect`                                                                        |                                                                                                                                                                                                                                             |
| selection fixture source                                                                                                              | `POST /connectors` with the suite's selection fixture streams, one connection             |                                                                                                                                                                                                                                             |
| `controls.setEligibility`, `setSecondInstance`                                                                                        | none                                                                                      | no owner-eligibility hook                                                                                                                                                                                                                   |
| `controls.publishNextDeclaration`, `setDeclarationLabel`, `setClientIdentityNames`, `setIdentifierElection`, `loadAuthorizationState` | none                                                                                      | no hook                                                                                                                                                                                                                                     |
| `declarations`                                                                                                                        | none                                                                                      | `POST /connectors` takes connector manifests, not Core declarations; no read-back by revision; no fetch audit trail                                                                                                                         |
| `hostedClients`, `entryPoints`, `representativeSessions`, `privacyReport`, `narrowing`                                                | none                                                                                      | no hook                                                                                                                                                                                                                                     |

### The introspection recorder

Data Connect's resource server resolves every bearer by an authenticated RFC 7662 form POST to the
endpoint named by its `rsIntrospectionEndpoint` server option, and keeps no positive cache. The launcher
sets that option to `scripts/introspection-recorder.mjs`, started before the server because seeding
already introspects. The recorder forwards each lookup to the AS's `/introspect` and returns the AS's
answer, and records the lookup's times, method, header names, request media type, a SHA-256 of the
token and the delivered answer. It keeps no token and no header value. `src/data-connect-introspection.ts`
reads the record back after each protected request through the relay and gives the suite its
`ResourceIntrospectionFacet`:

- A lookup belongs to the protected request whose forwarding window contains it; outside every window,
  or inside two, it belongs to none.
- `tokenMatched` compares the token digest with the request bearer's digest. `authenticated` is the AS's
  own decision: it answers 401 when the caller's Basic credentials fail.
- `answer` changes the AS's real answer for one bearer: inactive, the token-kind changes, no
  authorization detail, a dropped stream, the `required_fields` changes, no `exp`, and `exp` in five
  seconds. Binding changes are refused (the answer carries Data Connect's own `grant_storage_binding`,
  not Core instance bindings), and so are owner-subject and grant-version changes; the cases that need
  them read Not verified and say why.
- `advance` waits in real time. The product has no clock control, and with no positive cache a real wait
  is the honest way to age one.
- `openSeparatedResources` returns the same capture. The deployment is separated in the sense the cases
  test: the resource server takes its authority from the AS's answer over HTTP. The signed blob redirect
  variant is not supplied.

The target-level `separatedIntrospectionFixture` (issuance, frozen-read and time-read captures with
independently recorded approval facts) is not assembled yet.

## Product inputs the product lacks

Named by the brief: `expiredGrantToken`, `tokenWithIntrospectedKind`, `grantWithSchemaVersion`,
`expireSyncCursor`. Found while reading routes: controllable clock; crash and restart hooks;
owner-eligibility control; declaration admission by Core declaration; erase disposition on owner
revoke; owner choices on the consent route.

## Out of scope for the role

`heldData` and `sourceArtifacts` records (above). Records of the client, profile-publisher and
specification-publisher roles stay out of the plan, as `buildAssessmentPlan` does for unclaimed
roles.

## How the run is made

`../run.sh` fetches the pinned suite and product, and `../scripts/data-connect-target.sh run` installs,
boots and stops the product and the recorder, then runs the suite's standard path,
`src/cli.ts --target conformance/src/data-connect-target.ts`. The target supplies its families in
`setup()`, so the one run writes the legacy report, the requirements report and the four-outcome
assessment. `../reports/` keeps them at the pins, with `data-connect.expected.json` for `--check`. One
boot, one run.
