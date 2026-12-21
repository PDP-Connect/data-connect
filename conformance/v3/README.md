# DataConnect conformance kit (contract 3)

What the PDPP conformance suite needs to measure DataConnect's authorization server and resource server: a
declaration, the parameters with routes, identities, one client and the owner's sign-in and consent pages, and a
launcher that boots a throwaway server. The suite sends every request itself and decides every result.

| File | Holds |
| --- | --- |
| `declaration.json` | roles, topology, the 21 capability answers each with a source line, and what is not offered |
| `parameters.base.json` plus `parts/*.json` | pins, listeners (`AS`, `RS`), addresses, identities, the client, routes, owner pages, build list |
| `launch` | verbs `prepare`, `up`, `down`, `release`; one fresh SQLite store per run under `$PDPP_STATE_DIR` |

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
loopback listeners, and writes the credentials file only after both discovery endpoints answer. Each `up` gets a
private SQLite state directory; cleanup and `down` use the server's recorded start identity and a Linux pidfd
rather than a bare PID. Use a Linux host with a pidfd-capable Python, and use the suite's own process-group
cleanup if a launcher's process is killed before it can clean up.

## Known limits of this kit

- DataConnect has no setting for token or grant lifetimes and no clock verb, so `configurations.builds` is empty.
  The pinned suite treats absent lifetime controls as an intake gap; expiry records are not measured.
  The kit does not simulate those controls or mark an unrun test as passing.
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
  `json_path`, `mime_type` query parameters, raw blob body). The contract calls it once per blob with that blob
  and its record key in scope, so `{record.key}`, `{blob.path}`, `{blob.contentType}` and `{blob.text}` are
  all bound values; the earlier template fault came from using `{record.key}` outside that scope.
- The suite's `declarationDocumentSubmit` route is not declared: DataConnect's `POST /connectors` takes a connector
  manifest, not a whole Core declaration document, so there is nothing to point it at (the first draft's gap G6).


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
