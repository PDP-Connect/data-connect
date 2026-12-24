# DataConnect conformance kit (contract 3)

What the PDPP conformance suite needs to measure DataConnect's authorization server and resource server: a
declaration, the parameters with routes, identities, one client and the owner's sign-in and consent pages, and a
launcher that boots a throwaway server. The suite sends every request itself and decides every result.

| File | Holds |
| --- | --- |
| `declaration.json` | roles, topology, the 21 capability answers each with a source line, and what is not offered |
| `parameters.base.json` plus `parts/*.json` | pins, listeners (`AS`, `RS`), addresses, identities, the client, routes, owner pages, build list |
| `launch` | verbs `prepare`, `up`, `down`, `release`; one SQLite store per suite instance, reused on start-again |

## Run

From a checkout of `PDP-Connect/pdpp` at the commit in `parameters.base.json` plus `parts/*.json` `subject.pins.suite`, with
`pnpm install --frozen-lockfile --filter @pdpp/conformance-suite...` done, and this repository installed:

```sh
product=/path/to/data-connect
product_sha=$(git -C "$product" rev-parse HEAD)
cd packages/conformance-suite
node --import tsx src/run/main.ts run --product "$product/conformance/v3" \
  --pin "product=$product_sha" --executor suite --out /new/empty/dir
```

The parameter file records the kit's integration baseline. For an actual run, pass the exact source commit with
`--pin product=...`; `prepare` reports it on its last stdout line as `{"built":{"product":"…"}}`. The launcher
refuses changed tracked or untracked product files (kit-only edits are allowed). It starts one process with two
loopback listeners, and writes the credentials file only after both discovery endpoints answer. Start-again uses the
same private SQLite state directory; a new suite instance gets a different one. A per-instance file lock is held by
both launcher and server to prevent duplicate writers and to recover a stale receipt after both have stopped.
Cleanup and `down` use the recorded process start identity and a Linux pidfd, not a bare PID. Use a Linux host with
`flock` and pidfd-capable Python, and use the suite's process-group cleanup after a forced kill.

## Known limits of this kit

- The launcher offers `durable` because the suite can now stop and reopen the same SQLite store. The kit has no bound
  token/grant lifetime setting or clock verb. It does not simulate them or infer that expiry cases passed.
- The capability answers cite repository lines that resolve but were chosen quickly; the product team should
  confirm each answer and its source before anyone relies on the claim.
- No second owner, owner narrowing or language choice is offered (`notOffered`).
- The launcher configures both public origins to match the suite’s loopback listeners and checks both discovery documents before signing in.
- `declarationSubmit` needs the product's own name for each suite source: `sourceAliases` maps the two fixture sources
  to `pdpp-conformance-fixture` and `pdpp-conformance-selection`; without them the suite sent a URL as `connector_id` and
  DataConnect answered 400.
- Two instances of one source: DataConnect's storage model has many connector instances per source (`connector_instance_id`),
  but the only way to create a second one is a device exporter's enrollment (`reference-implementation/server/routes/ref-device-exporters.ts:933`,
  `/_ref/device-exporters/enroll`, which needs an enrollment code and a device), not a route an owner bearer can call. Ingest
  by `connector_id` alone with two active instances answers `ambiguous_connector_instance`
  (`reference-implementation/server/stores/connector-instance-store.ts:944`). The kit therefore declares `multi-instance` false; the
  suite's own check of that answer (a probe that seeds two instances) is the evidence either way. The tokens family needs
  the same seed.
- `blobUpload` binds the product's `POST /v1/blobs` (owner bearer; `connector_id`, `stream`, `record_key`,
  `json_path`, `mime_type` query parameters and raw bytes). The suite supplies the exact fixture bytes via
  `bodyBytes`, with `{record.key}`, `{blob.path}` and `{blob.contentType}` bound for that blob.
- The suite's `declarationDocumentSubmit` route is not declared: DataConnect's `POST /connectors` takes a connector
  manifest, not a whole Core declaration document, so there is nothing to point it at (the first draft's gap G6).



## Disposition of the unmeasured controls

These counts are from the triage of the published run, not results of this change. The product citations below are
already recorded in this kit. Do not replace a missing capture with a stub or infer not-applicable merely because
an adapter control is missing.

| First reason | Records | Binding or remaining gap |
| --- | ---: | --- |
| `control:families.tokens` | 184 | The suite builds the family after it can seed and read real fixture data and find a token-issuance journey. The kit already supplies dynamic clients, ingest, and owner pages. This patch provides durable restart state; the declaration/seed gate remains with its owner. |
| `control:selectionFixture` | 55 | Requires an accepted real selection declaration, seeded records, and product observations. Do not build an in-memory replacement. |
| `fixture:completed-observation` | 55 | Mixed observations, not one control. Preserve the actual product response and classify each case separately after setup is unblocked. |
| `fixture:retained-selection-declaration` | 28 | Needs the product's retained snapshot, not the manifest that the kit submitted. No verified readback binding. |
| `control:controls.identityClient` | 26 | `parts/routes.json` registers ordinary public clients; it does not establish hosted identity/trust variants or their independent fixture authority. |
| `control:resources.introspection` | 19 | The product serves authenticated machine RFC 7662 on its AS listener. The pinned suite treats a kit `introspect` route as locally equivalent in its resource fixture and records no AS call. Do not bind it until the suite can observe the real HTTP boundary or isolate the AS-only observation. |
| `control:declarations` | 18 | Registered manifest intake is already bound by `parts/routes.json`; independent suite controls remain gated on accepted declaration and observations (outside this patch). |
| `control:seed` | 17 | Real ingest/delete is already bound. It cannot seed the declared fixture until the real manifest is accepted and source/stream identity can be read back. |
| `control:owner-review` | 16 | Sign-in, show, approve and deny page tasks already exist in `parts/pages.json`; case-level failures need the real review and callback trace. |
| `control:representativeSessions` | 13 | Already not offered: `declaration.json` cites `reference-implementation/server/routes/as-consent.ts#L16`; a second user credentials fixture is not a representative. |
| `fixture:family-resourcetopology-co-located-local` | 13 | One process launches separate AS and RS listeners; protected reads use an authenticated HTTP call to the AS. Different origins alone do not prove a separately deployed AS, and shared process alone does not prove local resolution without a call. |
| `fixture:disposable-record-read-fixture` | 11 | Launcher provides isolation, and ingest/blob paths are bound, now with raw fixture bytes. A diagnostic still needs a successfully seeded and observed real record. |
| `fixture:seeded-streams` | 11 | The suite must observe stream data after declaration and ingest; a kit list of stream names is insufficient. |
| `input:role-manifest` | 11 | Kit roles are in `declaration.json` (AS and RS). That is not an independently sourced deployment role manifest for cases that ask for one. |
| `control:openProviderAction` | 10 | Already declared not offered, citing `reference-implementation/server/routes/rs-read.ts#L1785`. Ingest is not a provider action. |
| `control:otherClient` | 10 | `parameters.base.json` already binds two public clients through real registration. Observe two distinct client IDs before attributing a lack of the other-client fixture to a missing binding. |
| `control:introspect` | 9 | The machine route is not an owner-session route. Keep it unbound until an authentic RS caller and correlated read can be represented without the local-equivalence assumption. |
| `input:detected-restore-paths` | 8 | The launcher can reopen the same store. It has no verified lifecycle history restore detector; do not claim that it detects database or host rollback or treat missing evidence as an empty verified list. |
| `control:submitDeclarationDocument` | 6 | The existing product route accepts a connector manifest, not a complete supplied Core declaration (see known limits); leave the separate route unbound. |
| `control:narrowing` | 6 | Already explicitly not offered by kit. Source citation: `reference-implementation/server/routes/as-consent.ts#L813`. |
| `control:resources.publishTimeRevision` | 6 | Must publish and read back a revised real declaration across retained access context; no binding confirmed here. The declaration path is separate work. |
| `control:identities` | 5 | Launcher proves a real owner login/device exchange; kit declares one owner and no generator for independent identity cases. More specific blockers need a case receipt. |
| `rerun` | 71 | The old restart always chose a fresh store and a killed launcher could leave its admission marker. That deterministic harness defect is fixed here. The public aggregate alone does not tell which inconclusive records came from it; no retry loop or changed expected verdicts. |

The disposable public client registration explicitly asks for authorization-code and refresh grants. A
refresh verdict still needs an observed access/refresh-token response, not only registration. The private-key JWT
client capability is not a Basic-auth confidential fixture. The durability launcher has no lifetime override
control. Filter/declaration lookup order statements require the suite's independently reviewed statement input.

## Measuring in CI

The measurement and offline-join tools are separately pinned in `conformance/suite-pins.sh`.
CI measures the checked-out revision using `--pin product=<checkout SHA>`; the launcher reports the same commit in `prepare`.
Eight disposable groups are joined only when every planned slice has a complete receipt and confirmed cleanup.
The public artifact is the suite's assessment, not server logs, and a complete measurement does not mean that every record passed.

CI compares the joined public assessment to `conformance/scripts/assessment-baseline.json`. A lost pass, new fail, new error or dropped fail is red. Other worsened or missing records are listed for review. The compact file keeps pass/fail/error as individual rows, plus only role and ID indexes for other verdicts so disappeared records remain visible. The full public JSON and Markdown are still the published evidence.

To record or refresh the baseline, download `dataconnect-conformance-assessment` from one trusted, complete run at the intended pins. Check the suite revision, Core text, run date, verdicts and evidence gaps. Generate the compact baseline from the JSON and commit it alongside the matching suite-generated public JSON and Markdown.

```sh
mkdir -p conformance/reports
node conformance/scripts/compare-result.mjs --record /path/to/extracted/assessment.json --out assessment-baseline.next.json
# Review the compact diff before replacing the committed baseline.
mv assessment-baseline.next.json conformance/scripts/assessment-baseline.json
cp /path/to/extracted/assessment.json conformance/reports/assessment.json
cp /path/to/extracted/assessment.md conformance/reports/assessment.md
```

**First publication:** older artifacts had JSON only. Use the next complete run that uploads both files, not a hand-written Markdown summary, and remove the first-publication note from the repository README when committing the pair.

The workflow uploads the joined assessment before running the gate, so a complete measurement can supply the artifact even when the old baseline is missing or incompatible. Do not refresh to suppress an unexplained regression. A targeted re-measurement of regressions is a follow-up; this workflow uses the joined verdict directly.
