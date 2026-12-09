# PDPP conformance for Data Connect

This directory assesses Data Connect's authorization server and resource server with the public PDPP
conformance suite ([PDP-Connect/pdpp](https://github.com/PDP-Connect/pdpp), `packages/conformance-suite`). It
holds what Data Connect owns: the target module that drives the product over HTTP, the launcher that boots it,
the introspection recorder, and the reports. The suite owns the cases, the stand-in peers, the target interface
and the report format. Its `docs/targets/README.md` describes that split.

PDPP has no reference implementation. Data Connect is a product under assessment, and a Fail here is a correct
result about the product, not about PDPP.

## Run it

From a clean checkout of this repository:

```sh
conformance/run.sh --out /absolute/path/to/empty/out           # writes report.json, report.md, assessment.json, ...
conformance/run.sh --out /absolute/path/to/empty/out --check   # also compares with reports/data-connect.expected.json
```

The command fetches the suite at `PDPP_SUITE_COMMIT` and Data Connect at `DATA_CONNECT_COMMIT` (both in
`suite.env`), installs and builds that Data Connect commit once, boots it on loopback ports inside the suite's
`test-sandbox` with no network, seeds it over HTTP, runs every case for the authorization-server and
resource-server roles, and stops it. Fetching and installing are the only steps that need a network. Besides the reports it writes `evidence/` (the suite's evidence pack: `public/` holds the report views a team may publish, with the worklist first; `private/` holds the request and answer behind each failure). `WORKLIST.md` here is the reading of that run: what to fix, by owner. Set `DC_TRACE=1` to see each refused arrangement step and its body on stderr. Exit codes:
0 complete pass, 1 a failure, 2 incomplete evidence, 3 a `--check` difference, 64 usage, 70 setup.

Run this directory's own tests, or typecheck it, against the same suite:

```sh
conformance/test.sh            # all of test/*.test.ts
conformance/test.sh --tsc
```

## How it fits together

- `suite.env` pins the suite commit and the Data Connect commit. To change either, edit it, run
  `conformance/run.sh --out DIR --check`, regenerate `reports/` (below) and commit the difference in the same
  commit. `scripts/move-pin.sh <40-hex commit>` sets `PDPP_SUITE_COMMIT` and changes no other line.
- `scripts/suite.sh` fetches the suite once into `~/.cache/pdpp-conformance/<commit>`, installs its
  dependencies, and links `node_modules/@pdpp/conformance-suite` here to it. Git ignores the link. `src/` and
  `test/` import the suite only by that package name, its public entry point. Pass `--suite DIR` to use a PDPP
  checkout you already have.
- `scripts/data-connect-target.sh` is the launcher: it builds the pinned checkout, starts the introspection
  recorder and the server as owned child processes, seeds the github fixture, writes the per-run target
  configuration and the deployment and adapter-fixture manifests, and runs the suite's CLI with
  `--target conformance/src/data-connect-target.ts`.
- `scripts/introspection-recorder.mjs` sits between the resource server and the AS's `/introspect`, through
  Data Connect's own `rsIntrospectionEndpoint` server option. It forwards each lookup unchanged and records its
  shape, so the introspection cases can see what the resource server asked and what it did with the answer. When
  a case asks for a changed answer (an inactive bearer, an unknown token kind, a malformed `required_fields`),
  the recorder changes the AS's real answer for that bearer only.
- `src/data-connect-adapter.ts` drives the product's routes for the legacy cases.
  `src/data-connect-families.ts` builds the case families from the same routes. `src/data-connect-relay.ts`
  maps the suite's instance names to the handles Data Connect assigns. `src/data-connect-introspection.ts` joins
  the recorder's lookups with the relay's protected requests.
- `docs/data-connect.md` is the assessment plan: the routes used, the controls per family, and the inputs the
  product lacks.
- `reports/` holds the report at the pins in `suite.env` and `data-connect.expected.json`, the per-case and
  per-clause outcomes `--check` compares with. Regenerate them with
  `conformance/run.sh --out DIR`, then
  `node --import tsx <suite>/packages/conformance-suite/scripts/check-expectations.ts DIR reports/data-connect.expected.json --update`
  and copy `DIR/assessment.json`, `assessment.md`, `report.json` and `report.md` into `reports/`.

## Moving the pin to Data Connect's own head

Today `DATA_CONNECT_COMMIT` pins `59a3fb48`, the commit the suite's earlier in-repository target assessed, so
this report is comparable with that one. Data Connect's development branch has moved on since. To assess the
code beside this directory instead:

1. Set `DATA_CONNECT_COMMIT=self` in `suite.env`. `run.sh` then builds and assesses this checkout at its
   `HEAD`. Only a clean checkout contributes the deployment manifest, so commit first.
2. Run `conformance/run.sh --out DIR --check`. Expect differences: they are the product's changes since `59a3fb48`.
3. Regenerate `reports/` as above and commit them with the `suite.env` change. Read each moved outcome before
   committing: a new Fail is a product finding, and a new Not verified names an input the launcher or adapter
   no longer supplies.
4. When this directory reaches Data Connect's `main`, run the same steps there. From then on a product change
   that moves an outcome updates `reports/` in the same commit, like the suite's own self-test does in pdpp.

The same applies to `PDPP_SUITE_COMMIT`: moving it to a newer suite commit can change outcomes because the suite
changed, and the regenerated `reports/` shows which.

This code came from the PDPP repository, where it was Apache-2.0 licensed. Each file keeps its notice.
