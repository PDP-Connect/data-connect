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
cd packages/conformance-suite
node --import tsx src/run/main.ts run --product /path/to/data-connect/conformance/v3 --executor suite --out /new/empty/dir
```

`subject.pins.product` is the integration commit the kit was written on; it excludes `conformance/`.

## Known limits of this kit

- DataConnect has no setting for token or grant lifetimes and no clock verb. The suite refuses a throwaway server kit
  that builds neither (contract 4.1). `configurations.builds` lists `lifetimes` so the run can start; `launch up`
  answers any configuration with exit 3 (not offered). The product team must either add lifetime settings or say
  the kit should not claim the build.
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
