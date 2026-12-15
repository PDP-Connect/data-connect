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
- `declarationSubmit` posts the source as a connector manifest to `POST /connectors`. DataConnect answers the suite's
  declaration with HTTP 400 `invalid_request`, which leaves 235 records not-run. The route body needs the product team's
  review of which manifest members the product requires (the first draft of this kit left this open as gap G6).
