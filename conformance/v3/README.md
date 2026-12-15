# DataConnect conformance kit (contract 3)

What the PDPP conformance suite needs to measure DataConnect's authorization server and resource server: a
declaration, the parameters with routes, identities, one client and the owner's sign-in and consent pages, and a
launcher that boots a throwaway server. The suite sends every request itself and decides every result.

| File | Holds |
| --- | --- |
| `declaration.json` | roles, topology, the 21 capability answers each with a source line, and what is not offered |
| `parameters.json` | pins, listeners (`AS`, `RS`), addresses, identities, the client, routes, owner pages, build list |
| `launch` | verbs `prepare`, `up`, `down`, `release`; one fresh SQLite store per run under `$PDPP_STATE_DIR` |

## Run

From a checkout of `PDP-Connect/pdpp` at the commit in `parameters.json` `subject.pins.suite`, with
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
  A suite that requires one of those controls for a throwaway server will refuse this kit. This is intentional:
  the launcher does not offer these controls, and a refusal is not a conformance result.
- The capability answers cite repository lines that resolve but were chosen quickly; the product team should
  confirm each answer and its source before anyone relies on the claim.
- No second owner, owner narrowing or language choice is offered (`notOffered`).
- A plain boot advertises `http://localhost:<port>` as the resource and query base
  (`reference-implementation/server/index.ts:10566`) while the kit's address is `127.0.0.1`. The suite accepts the other
  loopback name for local runs only; a deployed run needs the product to advertise its own address.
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
- A `blobUpload` route that uses `{record.key}` made the suite stop other cases with a template fault, so it is left out.
- The suite's `declarationDocumentSubmit` route is not declared: DataConnect's `POST /connectors` takes a connector
  manifest, not a whole Core declaration document, so there is nothing to point it at (the first draft's gap G6).
