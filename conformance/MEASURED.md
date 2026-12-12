# Measured run

One run, Sat Dec 12 2026, 05:51 to 05:55 UTC (`date -u`). The VM was `pdpp-conf-offload-dckit-1212054942`, an n2-standard-16 in project `corsali-development` with label `purpose=pdpp-conf-offload`. It was created at 05:49:42Z and deleted at 05:54:57Z. The filtered `gcloud compute instances list --filter='name~dckit'` printed no rows after the delete. The suite step took about 13 s.

| What | Commit |
| --- | --- |
| Kit | `c51c0d2ac8cd` (this branch; product tree is DataConnect origin/integration `4fb8048af78d`) |
| Suite | `674ebef1a269` (PDP-Connect/pdpp `after/thin-suite-1212`). It was shipped with `git archive`, and the VM tree hash `5b8ff36c8ec2` matches the source. The VM made its own commit, `c878a18d5ecf`, so the report's `suiteRevision` names that commit. |
| Stand-in runner | four files outside the kit (README gap G1): `run-launcher.sh` (launch up, target config, `init --answers`, suite CLI, launch down, admissions), `target.mts` (the suite's `httpTargetFromConfig` plus AS URL, introspection credential, owner-read parameter), `scoreboard.py`, and `required-count.mts` |

The deployed entry was the only door used (ROLE-MAP.md). The owner password was set, client registration was public, and the owner bearer came from sign-in and device approval. No client grant was minted.

## Admissions (suite `admissions`, required records)

| Role | Required | Satisfied | Missing | Pending statements | Other party | Excluded | Verdicts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| authorization server | 718 | 0 | 690 | 25 | 1 (P3-4) | 2 | not-run 715, uncovered 2, not-applicable 1 |
| resource server | 430 | 0 | 424 | 2 | 0 | 4 | not-run 423, uncovered 4, fail 3 |
| client | 241 | not measured | | | | | plan only (gap G8) |

Neither role is registered-eligible. The participation-form and accountable-party items are unconfirmed, which is the team's act.

## Prediction against measurement

| Role | Pass predicted / measured | Fail predicted / measured | Missing predicted / measured |
| --- | --- | --- | --- |
| authorization server | 8 / 0 | 2 / 0 | about 682 / 690 |
| resource server | 5 / 0 | 4 / 3 | about 419 / 424 |

The missing counts landed within 8 of the prediction, and both stayed above the 650 and 400 floors. The pass and fail counts missed. Each miss is explained below.

### Every miss

1. **Authorization server: 8 passes predicted, 0 measured.** The prediction counted 60 legacy records as "config only" because a regex found no grant or fixture member in their test files. The run shows that these cases need controls the generic HTTP target does not have: `lifecycleDeployment` (91 records), `selectionFixture` (52), `owner-review` (13), `separatedIntrospectionFixture`, `identities` and others. The regex missed them because the case ids are built at run time and the controls are read through helpers. No authorization-server case reads only metadata and a credential. The fault is in the prediction method, not in the product or the kit.
2. **Authorization server: 2 fails predicted, 0 measured.** Both fails were expected to come from legacy metadata reads (8.4-1, the grant-lifecycle endpoint). Those records need `families.authorization` and were Not run. The 12-09 fat-kit fail stands until a family runs. It is not re-measured here.
3. **Resource server: 5 passes predicted, 0 measured.**
   - `8.5-3` (RS-16, metadata published) **fails** on a product finding. See the next section.
   - `8.17-5` and `8.17-14` (RS-11) are Not run, reason `control:issueGrant` ("Requires a seeded stream and an active client grant"). In the 12-09 run they passed only because the fat kit minted a grant. The thin kit mints none, and the page driver that would get one through the deployed entry is gap G3.
4. **Resource server: 4 fails predicted, 3 measured.** The measured fails are `8.5-1`, `8.5-3` and the `8.0-1` aggregate. The predicted fails `8.5-5` and `8.17-1` are Not run (`control:issueGrant`) for the same reason as item 3.
5. **A run discarded before this one (run2).** The stand-in passed `expectedAuthorizationServers` from config. That made `8.L2054b` not-applicable on a value the stand-in supplied, and the record counted as satisfied. That is a pass resting on kit-supplied input, which is what provenance check P1 exists to refuse. The parameter was removed. This run has 0 satisfied on the resource server, and every remaining verdict rests on a product capture or on a missing control.

## Finding: resource-server metadata names a dated contract, not `0.1`

Records `8.5-1`, `8.5-3` and the aggregate `8.0-1` fail in `hasCoreMetadataValues`
(`packages/conformance-suite/src/tests/resource-family-access.ts:1948-1967` at the suite commit). The check requires `pdpp_provider_connect_version === "0.1"`. Core spec, protected resource metadata table (`spec-core.md:2047`): "For a resource server claiming this specification's v0.1 conformance, the value MUST be `"0.1"` and that contract MUST be supported."

Captured response (evidence pack, `GET {RS_URL}/.well-known/oauth-protected-resource`, request host `127.0.0.1`):

```
HTTP 200
pdpp-version: 2026-04-06
{
  "resource": "http://localhost:47979",
  "authorization_servers": ["http://127.0.0.1:38653"],
  "pdpp_core_query_base": "http://localhost:47979/v1",
  "pdpp_provider_connect_version": "draft-2026-04-16",
  "pdpp_self_export_supported": true,
  "pdpp_token_kinds_supported": ["owner", "client"]
}
```

This is a product bug, and the product was not changed. It matches the known version issue: the server refuses `PDPP-Version: 0.1` with 400 `unsupported_version` (`reference-implementation/server/index.ts:7886-7897`). The fix is in the product and has two parts: advertise `"0.1"`, and serve that contract at the query base.

The response also names `resource` and the query base on `localhost` when the request came to `127.0.0.1`. No record failed on that in this run. Cases that compare the `resource` value to the URL the client fetched will see the mismatch once they run.

## Missing, grouped by cause

Each missing record is counted once. A record with several reasons goes to the first group in this order: family, fail, grant, lifecycle, declaration, identities, capability, metadata input, fixture.

| Cause | Authorization server | Resource server | Gap |
| --- | ---: | ---: | --- |
| No case family (`families.authorization`, `families.tokens`, `families.resources`) | 461 | 325 | G2 |
| No grant through the deployed entry (`owner-review`, `issueGrant`, `issueRefreshableGrant`, selection and consent controls) | 82 | 15 | G3 |
| No lifecycle deployment control (restart, reset, lifetimes) | 91 | 1 | G1, G13 |
| No suite-built fixture or completed observation (`fixture:*`, `seed`, `*Fixture` controls, `openProviderAction`) | 29 | 69 | G4, G10 |
| Declaration submission takes a manifest | 7 | 0 | G6 |
| Identities or second owner | 3 | 1 | G11 |
| Capability answered No or needs captures (`token-revocation` 14, PAR 2; RS: signed blob redirect, live passthrough, multi-instance, evidence profiles, provenance policy) | 16 | 10 | Product answers. A No answer leaves a record Not run, not not-applicable. |
| Metadata input missing (`input:core-query-base` 5.8-2; `input:role-manifest` 8.3-11) | 1 | 1 | 5.8-2 is product-side: the suite's core-query-base reader rejects this metadata. |
| Fail (violation) | 0 | 2 | Product finding above. The `8.0-1` aggregate is the third fail. |
| **Total** | **690** | **424** | |

The per-reason counts behind this table are in the scoreboard output of the run. They are reproduced exactly in `expected.json`, one row per record with its verdict and reason code.

## What this run proves and what it does not

- **Proven:** DataConnect runs as a throwaway on fixtures in its deployed posture. The kit's launcher starts it, signs the owner in, approves a device code, loads fixture records through the owner's ingest route, and stops it. The suite reads it through the thin kit with no kit TypeScript. The one product-capture fail is a real Core violation.
- **Not proven:** any pass. Every required record that could pass needs a suite mechanism that is not built yet (G1 to G4, G10) or a grant through the owner's consent page (G3). The client role was not run.
