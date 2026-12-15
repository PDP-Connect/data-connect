# PDPP conformance kit for DataConnect (thin)

This directory lets the PDPP conformance suite (`PDP-Connect/pdpp`, `packages/conformance-suite`) assess DataConnect's
authorization server and resource server. It follows the suite's thin adapter contract (ADAPTER-CONTRACT.md at the
commit in `suite.env`): the kit holds only what DataConnect's team must supply, and the suite sends every request,
drives supported pages, captures every answer and decides every result. The pinned suite needs a compatibility
runner in [legacy-runner/](legacy-runner/) to load this kit.

| File | Contract category | What it holds |
| --- | --- | --- |
| `answers.json` | answers | Product facts the suite asks for, each with its source line; `null` is unanswered and keeps every record selected. |
| `target.json` | config | Discovery URLs, the client to register, credential env names, route templates for owner actions Core leaves to the product, and the deployed client entry. |
| `launch` | launcher | `up`, `env`, `restart`, `reset`, `down` of a throwaway server; `backup` and `restore` are refused. One JSON object on stdout per verb. |
| `parameters.json` | parameters | The contract's `pdpp-conformance-controls/2` parameters: the owner and client identities, the owner's sign-in and consent pages (`pages`: tasks `sign-in`, `show`, `approve`, `deny`, each a list of commands), and the routes that declare the source (`declarationSubmit`) and load its records (`ingest`). The suite fills the routes with its own cast of test records. |
| `statements/slots/*.json` | signed statements | 32 unsigned draft slots, one per statement record of the two roles. Nothing here is signed; no run reads them. |
| `expected.json` | expected results | Per record: the verdict and reason code of the measured run (written from `MEASURED.md`'s run). |
| `run.sh`, `suite.env` | | The one command, and the pinned suite and product commits. |
| `ROLE-MAP.md`, `PREDICTION.md`, `MEASURED.md` | | Roles and the deployed entry; the prediction written before the first run; the measured run and its reading. |

## Run it

```sh
conformance/run.sh --out /abs/empty/dir --suite /path/to/pdpp/packages/conformance-suite
```

`--suite` is a PDPP checkout at `PDPP_SUITE_COMMIT` with `pnpm install --frozen-lockfile --filter
@pdpp/conformance-suite...` done. The checkout’s product files must match `PDPP_PRODUCT_COMMIT`. `run.sh` installs
their dependencies on first use. The run needs Linux with `/proc` and Python 3 with PyYAML. After installing, the
run needs no account or network and touches no other DataConnect instance. `launch up` starts
`reference-implementation/server/index.ts` on loopback ports with a fresh SQLite store under the run directory, an
owner password the launcher generates, and the fixture records only.

Check out the kit commit named in [MEASURED.md](MEASURED.md). The `run.sh` wrapper records the kit checkout's HEAD
and requires a clean `conformance/` tree, including ignored and untracked files. It requires the suite checkout to
be clean at `PDPP_SUITE_COMMIT` and compares tracked product files outside `conformance/` with `PDPP_PRODUCT_COMMIT`.
It checks that the wrapper, input checker, pin file and suite package path resolve without symlinks. Its input
checker refuses symlinks that leave either checkout, checks both installed lockfiles against their workspace
lockfiles, and checks installed dependency names, versions and workspace links against the installed lockfiles.
`build-provenance.json` records the three commits and SHA-256 digests of the workspace and installed lockfiles.
Keep the output outside `conformance/`.

The compatibility runner compares the launcher's reported build with the kit HEAD recorded by `run.sh`. When
the suite loads the compatibility target, that target compares the per-run configuration's `kitCommit` with the
kit checkout's HEAD. These are the kit identity comparisons for the generic HTTP assessment and admissions
check that the pinned suite runs.

The launcher readiness output lists credential variable names in `env.credentialVariableNames`. The runner reads
the values privately for the fixture run and discards the temporary target config after use.

Run the kit tests with `python3 -I conformance/test_kit.py`. They use synthetic credentials and disposable fixture servers.

## The deployed entry

The suite must enter DataConnect the way a real install is entered (ROLE-MAP.md, "Deployed entry"): a public client
registers itself, sends the owner to `/oauth/authorize` with PKCE, the owner signs in and approves on the consent
page, and the client redeems the code at `/oauth/token`. The kit obtains no client grant any other way. The launcher
obtains the owner's bearer through sign-in and device approval, then uses it for fixture ingest and owner reads.
The kit supplies no resource-server introspection credential. Records that need authenticated introspection
or a grant stay Not run where those fixtures are required.

The launcher reports `fixture-unavailable` for a second owner, custom lifetimes, external peers, backup and
restore. The pinned suite runs through the generic HTTP target, which omits these controls and records their
dependent cases as Not run. The launcher responses describe setup availability only.
See [ROLE-MAP.md](ROLE-MAP.md) for the deployment settings and the limits of the loopback instance.

## Gaps

Each is a mechanism the contract names that the suite (or the contract) does not have yet, or a product limit. The
kit files are written in the contract's shape regardless; `MEASURED.md` counts the records each gap leaves Not run.

| # | Gap | Owner | Effect today |
| --- | --- | --- | --- |
| G1 | `pdpp-conformance run --launcher --target` (migration block B1) and the six JSON schemas are not built. | suite | A stand-in runner calls `launch`, turns `target.json` and `answers.json` into the suite's current generic HTTP target and `init` worksheet, runs the current CLI, then the admissions check. |
| G2 | The case families (`authorization`, `tokens`, `resources`) are built only by kit TypeScript today; the suite does not yet build them from metadata, route templates and browser tasks (blocks B6, B7, B8, B11). | suite | Every family-only record is Not run naming the missing family. This is most of both roles. |
| G3 | The suite's page driver runs the `pages` tasks in `parameters.json` against the deployed sign-in and consent pages. | suite | None for grants through the deployed entry. |
| G4 | Suite-built fixtures for `launch up --fixtures` (block B10) do not exist. | suite | The stand-in passes DataConnect's own GitHub seed manifest (`reference-implementation/fixtures/seed-manifests/github.json`) and four synthetic records. |
| G5 | Provenance tagging of every evidence row (contract 5.2) is not built. | suite | Passes on the generic HTTP target carry untagged rows; promotion check P1 would refuse them until tagged. |
| G6 | `declarationSubmit` here takes a connector manifest, not a Core source declaration document. | product / contract | Declaration-admission cases cannot submit the suite's own declaration. |
| G7 | DataConnect scopes owner reads to one connector with `connector_id`; the contract has no field for an owner-read scope parameter (`target.json` `ownerReadScope`). | contract | The stand-in passes it as the suite's `ownerReadParams`. |
| G8 | Client role: the contract drives a client only through browser tasks (`app.browser.json`); `@pdpp/cli` and `@pdpp/mcp-server` have no page. | contract | Client role not measured; plan count only. |
| G9 | The contract's closed list of browser tasks has no `sign-in` task, and every deployed DataConnect owner page needs one. | contract | `parameters.json` `pages` adds `sign-in`; the suite accepts it. |
| G10 | The route-template executor (block B8) is not built; also, the `ownerToken` template is one request, while DataConnect's owner bearer comes from a sign-in plus device approval (several requests and two pages). | suite / contract | The launcher obtains the owner bearer at `up` through those pages and exports it as `OWNER_TOKEN`. |
| G11 | A second owner (`up --owner second`) needs a second person, which DataConnect admits only through its People sign-in. | product / kit | Cross-subject cases are Not run. |
| G12 | Statements are unsigned drafts (signing is the team's act, never the kit builder's). | team | 27 required statement slots stay pending. |
| G13 | DataConnect has no setting for grant or token lifetimes, and no backup or restore action. | product | Timing duties that need a short lifetime, and restore duties, are Not run. |
| G14 | `expected.json` has no published schema yet (block B1). | suite | Written in the shape of the suite's current `check-expectations` file. |
