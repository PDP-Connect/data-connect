# Vendored cross-repo dependency tarballs (transitional)

## `@pdpp/reference-contract` — pinned tarball, not a registry release (Move B decision Q2, interim)

Move B's own decisions doc asked for either a published, pinned npm release, or a
generated snapshot. A real `npm publish` needs registry credentials this move did not
have available, so this pins the same way `PDP-Connect/pdpp`'s own `vendor/` directory
already pins `@pdpp/collector-runtime` and `@pdpp/connector-protocol` from data-connect
(see that repo's `vendor/README.md` for the precedent this mirrors) — a committed tarball
built with a plain `npm pack`, referenced via a `file:` dependency, with its digest
recorded below.

`pdpp-reference-contract-0.1.0.tgz` was built via `npm pack` from `packages/reference-contract`
at PDP-Connect/pdpp main merge commit `99b06a77cbc7129c3fe97c0450a830f2a023e6ea` for PR #454
(merged and re-vendored 2026-10-22). The package bytes are unchanged by the merge, so the
existing tarball and its recorded SHA-256 remain valid. It replaces the earlier build from
`0d3deca19186a2185a6a15ab76c71352d10e627e` (`main`, 2026-09-02). SHA-256 is recorded in
`SHA256SUMS` in this directory.

**Update (2026-12-21): one-line patch for has_one relationships.** The vendored
`dist/public/source.js` and `src/public/source.ts` check a `has_one` relationship's
`foreign_key` against the related stream, as Core requires and as `has_many` already did
(PDP-Connect/pdpp commit `4c607370b5e645a043f6a47325b67e7ad7fcf496`, branch
`conf/contract-has-one-1221`). No other bytes changed: the tarball was unpacked, that line
was edited in both files, and the same `package/` tree was repacked. Re-vendor from a
pdpp release that contains that commit once one exists.

**Update (2026-12-21, later): has_one accepts the key on either side.** Published
connectors declare most `has_one` links with the key on their own stream (a reference to
the related record), not on the related stream as Core states. The strict check above
refused those connectors. `dist/public/source.js` and `src/public/source.ts` now accept a
`has_one` key found on either stream; `has_many` keeps the related-stream rule. Unpacked,
those two files edited, repacked with the same file order, owner and dates.

**Update (2026-12-22): Core v0.1.0 display languages and review display text.** The source
declaration schema takes a string or a language map for every display value, plus
`display.default_language`, `streams[].display.fields` and
`streams[].consent_time_content_may_exceed`, with Core's semantic checks on language keys,
time fields, and required and displayed field names (PDP-Connect/pdpp commit
`2de5ce9256`, branch `conf/suite-after-1222`). The approval review artifact in
`src/public/index.ts` takes optional `display_values` and `earlier_display_values`, which
are local to this repository. `src` was edited, `dist/public/index.js` and
`dist/public/source.{js,d.ts}` were rebuilt with `tsc`, and the same tree was repacked. The inferred schema
literal types in `dist/public/index.d.ts` are not regenerated.

**Update (2026-12-23): a device batch reply can report conflicts.** The reply of
`refIngestDeviceExporterBatch` takes an optional `conflicting_record_count`: how many
records an append-only stream kept as they were although the batch sent different data.
That line was added to `src/reference/index.ts` and `dist/reference/index.js`, and the same
tree was repacked. The inferred types in `dist/reference/index.d.ts` are not regenerated.

**Update (2026-12-25): `emitted_at` is optional in a search result.** Core lets no
client-token response carry `emitted_at`, so only the owner's search results have it. The
name was taken out of the `required` lists of `searchRecordsLexical`,
`searchRecordsSemantic` and `searchRecordsHybrid` in `src/public/index.ts` and
`dist/public/index.js`, and the same tree was repacked. The field itself is still described.
The same change is needed upstream in `PDP-Connect/pdpp`
`packages/reference-contract/src/public/index.ts`, or the next re-vendor drops it.

**Update (2026-12-25, later): no `subject_id` on reads.** The five read routes no longer list
the query parameter `subject_id`: the server never used it, and a token names its own person.
It was taken out of `src/public/index.ts` and `dist/public/index.js`, and the same tree was
repacked; the inferred types in `dist/public/index.d.ts` are not regenerated. The same change
is needed upstream in `PDP-Connect/pdpp`.

**Update (2026-12-27): a collector can send changes to its saved place.** The PUT body of
`refPutDeviceExporterSourceInstanceState` takes `changes` in place of `state`, its reply has
its own schema with `applied` and `state_version` and no required `state`, and the GET reply
takes `protocol_capabilities` and `state_version`. `src/reference/index.ts` and
`dist/reference/index.js` were edited and the same tree was repacked; the inferred types in
`dist/reference/index.d.ts` are not regenerated. The same change is needed upstream in
`PDP-Connect/pdpp` `packages/reference-contract/src/reference/index.ts`.

**Update (2026-12-29) — collector pairing.** `ownerCreateConnectionIntent`
accepts `connection_id` and describes the existing `collection_scope` option.
The enrollment step reports `target` and, for a new source,
`existing_connections`. The tarball includes the change in
`src/reference/index.ts` and the compiled JavaScript and declarations for
that operation. Carry this change to `PDP-Connect/pdpp` before re-vendoring.

`reference-implementation/package.json` depends on it via
`"file:./vendor/pdpp-reference-contract-0.1.0.tgz"`.

**Update (2026-09-02, data-connect seam-fix): compiled JS, not raw `.ts`, is now
vendored.** The package ships raw TypeScript source with no build step in `pdpp` itself
(`main`/`exports` there point directly at `./src/*.ts`) — that is fine inside `pdpp`'s
own repo, where Node's native type-stripping applies normally to first-party source, but
once vendored as a tarball unpacked into THIS repo's `node_modules`, every one of those
files sits under `node_modules`, and Node deliberately refuses to strip types there
(`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`) as a fixed platform policy. This broke
the `pdpp` CLI (`reference-implementation/cli/index.ts`) the moment any command reached a
`server/*.ts` file that imports `@pdpp/reference-contract` — a real defect for any real
invocation of this repo's CLI, not just a test-harness quirk (confirmed live: `node
cli/index.ts --help` crashed with this exact error before this fix).

Since `pdpp` itself is out of scope to change from here (this fix originates in
`PDP-Connect/data-connect`, and the true fix — publishing `@pdpp/reference-contract` with
a compiled-JS build — is the owner's call to make in `pdpp`), this repo's OWN vendoring
step now compiles the tarball's contents before packing, rather than shipping a
byte-identical `npm pack` of the source directory. Re-derivable:

```
npm pack packages/reference-contract   # from a pdpp checkout at the pinned commit
tar -xzf pdpp-reference-contract-0.1.0.tgz -C /tmp/rc && cd /tmp/rc/package
# add a temporary build tsconfig: noEmit:false, outDir:"./dist", rootDir:"./src",
# rewriteRelativeImportExtensions:true, declaration:true, include: src/**/*.ts + src/**/*.js
npx tsc -p tsconfig.build.json && rm tsconfig.build.json
# edit package.json: exports/main/types point at ./dist/... instead of ./src/...
# (9 exports subpaths + main + types; src/ stays in the tarball too, unedited, for
# anyone reading/debugging — only the exports map changed)
npm pack .
```

`src/` (raw TypeScript, for reference/debugging) and `test/` ship in the tarball
alongside the new `dist/` (compiled JS + `.d.ts`); only `exports`/`main`/`types` in
`package.json` changed to point at `dist/`. Every one of the 9 `exports` subpaths was
verified to import and resolve cleanly from the compiled output before repacking.

**Swapping to a real registry release is still a one-line change** once the owner
publishes `@pdpp/reference-contract` (ideally WITH a real build step, so this repo can
depend on a published semver range instead of carrying its own compile-and-repack step):
replace the `file:` path in `reference-implementation/package.json` with the published
semver range (e.g. `^0.1.0`), delete this tarball and its `SHA256SUMS` line, run `npm
install`. No other code changes are needed — the package's public surface (all 9
`exports` subpaths) is unchanged from the source it was packed from, only compiled.

**Update (2026-11-24): client request filters.** Rebuilt the compiled snapshot from
`PDP-Connect/pdpp` commit `e1e53961af` (`spec/client-query-filters`), built in a
scratch directory from a copy of that source. The exports point to compiled JS and
declarations; source is retained.
This adds grant schema 0.2.0 and selection-request `grant_version`.
The repacked package's `files` allowlist includes `dist`, `src`, `test`, and
`README.md`, so npm retains compiled output even when `.gitignore` excludes it.

**Update (2026-11-29): approval queue `client` block.** Added one optional property,
`client`, to `ApprovalItemSchema` (`GET /_ref/approvals` items) in `src/reference/index.ts`,
`dist/reference/index.js` and `dist/reference/index.d.ts`, and repacked from the previous
snapshot. Nothing else changed. The same change is needed upstream in
`PDP-Connect/pdpp` `packages/reference-contract/src/reference/index.ts`, or the next
re-vendor drops it:

```diff
     approval_id: { type: "string" },
+    client: {
+      additionalProperties: false,
+      properties: {
+        display_name: { type: ["string", "null"] },
+        registered_at: { type: ["string", "null"] },
+        return_host: { type: ["string", "null"] },
+        verified_domain: { type: ["string", "null"] },
+      },
+      required: ["display_name", "registered_at", "return_host", "verified_domain"],
+      type: ["object", "null"],
+    },
     client_id: { type: ["string", "null"] },
```

**Update (2026-12-14): time bounds may be a full-date.** `TimeRangeSchema` and
`TimeConstraintSchema` in `src/public/source.ts` and `dist/public/source.js` took only a
`date-time` for `since` and `until`. They now take a `date-time` or a `date`
(`TimeBoundSchema`); the server holds each bound to its stream's `consent_time_field`
type (`server/core-source-authorization.ts`). Nothing else changed. Repacked from the
previous snapshot. The same change is needed upstream in `PDP-Connect/pdpp`
`packages/reference-contract/src/public/source.ts`, or the next re-vendor drops it.

**Update (2026-12-14, second repack): the grant time constraint carries a `type`.**
`TimeConstraintSchema` in `src/public/source.ts` and `dist/public/source.js` gains an optional
`type` (`date` or `date-time`), and the `time_constraint` interface in `src/public/source.ts`
and `dist/public/source.d.ts` gains the same member. Core sets it at issuance from the
field's format; it stays optional so grants stored before this change still validate. The
inferred schema literal types in `dist` are not regenerated. Repacked from the previous
snapshot (`npm pack`); `pnpm-lock.yaml` and `SHA256SUMS` carry the new digests. The same
change is needed upstream in `PDP-Connect/pdpp` `packages/reference-contract/src/public/source.ts`.

**Update (2026-12-15, third repack): a grant stream carries `required_fields`.**
`ResolvedGrantStreamSchema` in `src/public/source.ts` and `dist/public/source.js` gains an
optional `required_fields` (array of unique non-empty strings, empty allowed, because Core
makes an empty array the value for an empty floor), and the `ResolvedGrantStream` interface in
`src/public/source.ts` and `dist/public/source.d.ts` gains the same member. Core requires
the AS to freeze it at issuance; it stays optional in the schema so grants stored before
this change still validate (`server/` decides what a grant without it reads as). The inferred
schema literal types in `dist` are not regenerated. Repacked from the previous snapshot
(`npm pack`); `pnpm-lock.yaml` and `SHA256SUMS` carry the new digests. Check an install with
`grep -c required_fields node_modules/@pdpp/reference-contract/dist/public/source.js`
(prints 1 on this tarball, 0 on an older one). The same change is needed upstream in
`PDP-Connect/pdpp` `packages/reference-contract/src/public/source.ts`.

## `@pdpp/polyfill-connectors` — pinned tarball, canonical `data-connectors` package (Move B seam closure)

The tarball remains in this repository for host-side conformance tests
and the reference-stack setup helper. It is a
development dependency only. Production Docker builds do not copy or install
it: the reference implementation reaches its helper surface through an
optional compatibility boundary, and executable connector implementations
come from the verified connector-install catalog. Keep this tarball until all
of those host-side consumers are migrated; removing it from the image is the
deployment boundary covered by this document.

Same interim mechanism as `@pdpp/reference-contract` above: a committed tarball built
with a plain `npm pack`, referenced via a `file:` dependency, digest recorded in
`SHA256SUMS`. This one pins `packages/polyfill-connectors` from `PDP-Connect/data-connectors`
— the canonical connector package Move A made real — at commit
`d2832953d999241f40129f0a8a14f0bd800c2923` (`main`, 2026-09-02), which merged
`data-connectors#56` adding the 33 export subpaths this moved server needs
(`connector-runtime`, `browser-handoff`, `credential-probe`, the `apple_health` /
`google_maps` / `google_maps_data_portability` / `netflix_export` / `whatsapp` connector
packages, etc. — see that PR for the full list), superseding the earlier pin at
`870b4cd495569f901671a7835be0696a787cf192` to also carry `data-connectors#57`'s fix for
the package's own `postinstall` hook (previously raw TypeScript, which crashed a plain
`npm ci` in any repo that vendors this tarball — see that PR).

This tarball is NOT a byte-identical `npm pack` of the package directory (unlike
`reference-contract` above): `@pdpp/polyfill-connectors`'s own `package.json` declares
its `@pdpp/collector-runtime` / `@pdpp/connector-protocol` / `@pdpp/reference-contract`
dependencies as `file:./vendor/*.tgz` pointing at ITS OWN nested vendor tarballs — paths
that resolve relative to wherever the package lands, which breaks once this tarball is
unpacked inside data-connect's own `node_modules` (nested `file:` deps do not compose).
Those three deps already exist natively in data-connect (`packages/collector-runtime`
and `packages/connector-protocol` as workspace members, `@pdpp/reference-contract` as
its own separate vendored tarball above), so before packing, this tarball's
`package.json` had those three deps rewritten from `file:./vendor/*.tgz` to `*` (matching
how `reference-implementation/package.json` itself already depends on
`@pdpp/collector-runtime`/`@pdpp/connector-protocol`), and its now-unused nested
`vendor/` directory was deleted. No other file was modified. Re-derivable: `npm pack` the
package from `data-connectors` at the SHA below, edit those three dependency lines the
same way, delete `vendor/`, `npm pack` again.

Host-side conformance tests and the reference-stack helper depend on it via
`"file:./vendor/pdpp-polyfill-connectors-0.0.1.tgz"`. The production server
uses `reference-implementation/server/polyfill-connectors-runtime.ts` as an
optional boundary: it loads the package's subpaths when the development
dependency is present, and returns safe empty or fail-closed behavior when the
catalog has not installed a connector. Manifest JSON access uses the package's
`readPolyfillManifests()` export in that development path rather than a direct
file-path read. Executable production implementations come from the verified
connector-install roots, not this tarball.

**Swapping the host-side dependency to a real registry release is a one-line change**
once the owner publishes `@pdpp/polyfill-connectors`: replace the `file:` path with the
published semver range, delete this tarball and its `SHA256SUMS` line, and run
`npm install`. The optional boundary keeps the package's public surface unchanged.

**Update (2026-09-03): pin moved to `data-connectors` commit `262c7bd80c9b4919a274702f6a75b0fb4e7fb1d0`
(`main`, merge of `data-connectors#68`, "fix(polyfill-connectors): publish JavaScript
entrypoints" — fixes `data-connectors#67`).** Supersedes the 2026-09-02 pin above and its
whole hand-rolled dual-compile workaround (depth-mismatched `manifests` export, flat/nested
`dist/` duplicates, the deliberately-excluded-and-broken `generate-static-secret-registry.ts`
— all of that is gone; see this repo's git history for the old note if the mechanism ever
needs archaeology). `data-connectors#68` fixed the defect class at its actual source: the
package's own `package.json` now has a real `prepack` hook
(`hydrate-vendored-runtime && build`) that runs a proper `tsc --project tsconfig.build.json`
covering `src/**`, all `connectors/*` needed transitively, `bin/local-device-exporter.ts`,
`bin/scrub-fixtures.ts`, `bin/test-fixture-capture.ts`, AND
`scripts/generate-static-secret-registry.ts` (the file `#67` found still broken) — compiled
IN PLACE (`.js` next to `.ts`, no separate `dist/` directory, so no depth-mismatch class of
bug is possible). `exports` already point at the compiled `.js` files directly from
`data-connectors`' own package.json; this repo's vendoring step no longer needs to touch
`exports` at all.

Re-derivable: `npm install && npm pack` the package from `data-connectors` at the pinned
commit (prepack builds automatically) — this alone was verified sufficient: extracted the
result, confirmed `src/manifest-registry.js` (compiled) sits next to `src/manifest-registry.ts`
(source, kept for reference/debugging), confirmed `@pdpp/polyfill-connectors/manifests`
imports cleanly, confirmed `scripts/generate-static-secret-registry.js` and
`bin/local-device-exporter.js` (the two entry points `#67` found crashing) both run to
completion with no `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`, from a real
`npm install`ed consumer. The only edit still needed post-pack is the same one this
package has always needed regardless of the TS-stripping fix: rewrite its two nested
`file:./vendor/*.tgz` dependencies (`@pdpp/collector-runtime`, `@pdpp/connector-protocol`
— both already exist natively in this repo, see above) to `*`, then delete the now-unused
`vendor/` directory the package shipped with. Note the ORDER matters: `npm pack`'s own
`prepack` (`hydrate-vendored-runtime`) needs `vendor/*.tgz` present to run, so do the
`file:`→`*` edit and `vendor/` deletion AFTER packing (on the extracted tarball contents,
then re-tar with `tar -czf out.tgz package/`), never before.

**Update (2026-09-03, later same day): pin moved again to `data-connectors` commit
`dc4008c348d7066a09c067f05189fd2f8c23c80f`** (`main`, merge of `data-connectors#70`,
"bless github, github/schemas, and fixture-samples exports"). The `262c7bd8` pin above
fixed TS-stripping but its own same-day companion commit also added a `package.json`
`"files"` allowlist narrowing the tarball to compiled `.js` under a short explicit list —
correct npm hygiene (a published package shouldn't ship raw source/tests to consumers),
but it dropped 1115 files this repo reaches into directly, causing 14 new local test
failures on a first attempt to re-vendor from `262c7bd8` as-is. Full enumeration of every
path this repo reaches past the blessed `exports`, and the classification of each, is
posted on `data-connect#55`'s own PR thread. `data-connectors#70` additively blessed the
two genuine narrow needs (`./connectors/github`, `./connectors/github/schemas`, and a new
`./fixture-samples` helper export backed by the package's own shipped fixtures — no raw
file paths exposed) rather than widening `files` back to raw source. Two remaining reaches
(a whole-connector-tree forbidden-import scan and this repo's own production
connector-path-discovery mechanism, both needing all 45 manifest-listed connectors'
source, not a named few) are NOT resolved by this pin — tracked as an open, bigger
decision, not something this vendoring step can paper over. Re-derivation recipe is
otherwise identical to the `262c7bd8` note above (`npm install && npm pack`, rewrite the
2 nested `file:` deps to `*` AFTER packing, delete `vendor/`, re-tar) — the `files`
allowlist and additive exports live entirely in `data-connectors`, nothing about this
repo's own re-vendor mechanics changed.

**Update (2026-09-03, later same day): pin moved a third time to `data-connectors` commit
`878b4cae785d1d444ff17fff5c44726528209745`** (`main`, merge of `data-connectors#74`, "fix
declarations for polyfill-connectors" — fixes `data-connectors#71`). The `dc4008c3` pin
above fixed the two named export needs but exposed a THIRD, separate defect: this
package's `tsconfig.build.json` set `declaration: false`, so its real build never emitted
any `.d.ts` for any of its 42 export subpaths — every TypeScript consumer (this repo
included) got implicit `any` for everything imported from it, tripping strict-mode
diagnostics. This was masked in every earlier local check here because this repo's own
INTERIM hand-rolled vendoring step (before `#68` existed) had set `declaration: true` in
its own scratch build config, shipping 120 `.d.ts` files that happened to paper over the
gap — first genuinely caught running `npm --prefix reference-implementation run typecheck`
(the exact command CI's "typecheck reference implementation" job runs, NOT the root
`npm run typecheck`, whose project references never actually cover this directory) against
a real `dc4008c3` re-vendor. `data-connectors#74` fixed it at source: `.d.ts` + `.d.ts.map`
now ship for all 42 subpaths, with NodeNext- and bundler-moduleResolution proofs and a
pack-time guard against regressing. Confirmed via
`npm --prefix reference-implementation run typecheck`: clean at this pin. Re-derivation
recipe is otherwise identical to the two notes above.

**Update (2026-09-03, later still same day): pin moved a fourth time to `data-connectors`
commit `c80e05bea98ba2eeda3bcf45598d9fb239a25902`** (`main`, merge of `data-connectors#75`,
"feat: ship all connector implementations"). This is the fix for the connector-tree-scope
gap that `runtime/controller.ts` and `test/connector-config-no-self-declaration.test.ts`
both had (see their own `SWAP POINT` comments, added as prep in an earlier commit on this
branch): the package now compiles and ships built JS + `.d.ts` for all 45 manifest-listed
connectors (previously only 12 were compiled), plus a new `./resolve` export —
`resolveConnectorImplementation(connectorId): { entry, manifest, brandIcon }` (file-URL
strings, safe for `await import(entry)` directly), backed by a generated
`connector-index.json` that also now ships in `files`. Unknown IDs throw a typed
`ConnectorImplementationNotFoundError` (`.code === "ERR_PDPP_CONNECTOR_IMPLEMENTATION_NOT_FOUND"`),
not a silent null/undefined. Verified directly against this pin from a real installed
consumer: `resolveConnectorImplementation("https://registry.pdpp.dev/connectors/ynab")`
returns a real `file://` entry whose module imports and exposes real exports; an unknown
ID throws the typed error. This repo's own `resolvePolyfillConnectorEntryPoint()` (in
`runtime/controller.ts`) and `listConnectorSourceFiles()` (in
`test/connector-config-no-self-declaration.test.ts`) were swapped to call this export
instead of walking `POLYFILL_CONNECTORS_DIR` — see those functions' own updated comments
for what changed. Re-derivation recipe is otherwise identical to the three notes above.

**Update (2026-09-06): pin moved to `data-connectors` commit
`8372d0308678985adf86c1a664bc251f50dc7246`** (`main`, including
`data-connectors#78` and `#77`). `#78` removes Signal's unsupported
`proven.local_collector` declaration; `#77` demotes unproven connectors and adds the
related-test selector. The tarball is rebuilt with the upstream `prepack` command, then
its nested `vendor/` directory and bundled copies of collector-runtime and
connector-protocol are removed. Its three in-repo dependencies
(`@pdpp/collector-runtime`, `@pdpp/connector-protocol`, and
`@pdpp/reference-contract`) are declared as `*`, so the host's pinned copies remain the
single runtime source. The tarball checksum and root lock integrity bind this exact
post-pack artifact.

**Update (2026-09-10): pin moved to `data-connectors` commit
`4c4c87fc337158ecfa640af3ebdbcceeafc7a0f3`** (`main`, the merge commit of
data-connectors#92). Rebuilt with `scripts/revendor-polyfill-connectors.sh` for the
malformed-line isolation fix and the Codex symlink-gap fix in data-connectors#92. The
upstream connector index is regenerated before packing; host-provided dependencies and
bundled local collector sources are updated using the same post-pack procedure above.
This replaces the three interim PR-head pins recorded while #92 was open
(`f57aa6f5a`, `f5adf2546`, `b17342743`), which are superseded and no longer current.

**Update (2026-09-18): pin moved to `data-connectors` commit
`243c3d726b278bc0da14b7047f37d9805c620e2f`** (`main`, data-connectors#139, the
LinkedIn/ChatGPT icon normalization fix). The prior pin (2026-09-10) had gone two days
stale with no automated signal: `scripts/revendor-polyfill-connectors.sh`'s connector-file
patch step (added for #92's malformed-line fix) does not apply to an icon-only change, so
this re-vendor ran the tarball-only portion of that script by hand — pack, repoint the
three in-repo `*` dependencies, strip `vendor/`/`node_modules`, update `SHA256SUMS`, clear
and refresh `package-lock.json` integrity — and skipped the `claude_code`/`codex`
connector-source copy, which is orthogonal to this pin and script-updates its own
hardcoded targets pin-to-pin. See `scripts/check-polyfill-connectors-tarball-freshness.mjs`
for the check that now fails CI instead of letting a future pin go silently stale.

**Update (2026-09-25): pin moved to data-connectors commit `d2d9007a91cd7e5035d6d70e5273985354d8dfff`.**
Rebuilt with `scripts/revendor-polyfill-connectors.sh` to clear the 7-day
freshness limit. This is the last data-connectors commit before the 2026-09-22
connector cutover; later pins change manifests this reference implementation
does not yet accept (for example `heb` stream selections without `resources`).
The bundled `claude_code` source stays at data-connectors@5f17986, as
`packages/polyfill-connectors/vendor-source.json` records.

**Update (2026-09-30):** the packed connector runtime includes the host Chrome CDP
patch from PDP-Connect PR #329. The upstream data-connectors pin predates this seam;
`scripts/check-polyfill-connectors-tarball-freshness.mjs` applies the same patch to its
rebuild before comparing package contents. The installed-package regression test
`test/connector-runtime-vendored-host-cdp.test.ts` guards the runtime shipped in the app.

## Terminal commit stream ordering

The terminal commit canonicalizer keeps version 1 and sorts stream names by
UTF-16 code unit before hashing. The collector carries an exact copy of the
canonicalizer; `local-device-envelope.test.ts` byte-compares it against this
tarball. The tarball was rebuilt (compile and repack, as described above) from a
clean merge in `PDP-Connect/pdpp` of `ebca7829c719123277ce03c5e46b50716347eb16`
(this ordering fix) and `e1e53961af` (`spec/client-query-filters`, the client
filters snapshot above). Replace it with a build of one pdpp commit once the
client-filters branch is on `main`.
