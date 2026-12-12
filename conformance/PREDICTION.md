# Prediction (written before the first run)

Written Sat Dec 12 05:45 UTC 2026 (`date -u`), before any run of this kit. The switch to the deployed entry (owner
password, public registration; ROLE-MAP.md) came after this was written and before any run; it changes no count
below, because neither version of the kit minted a client grant. Suite `674ebef1a269`, DataConnect
`4fb8048af78d`. Counts are over required records (level MUST / MUST NOT / normative), from the suite's own plan:
authorization server 718, resource server 430, client 241.

## Method

Static, cheap: the suite's plan (`buildAssessmentPlan`) lists each required record's cases; each case is either a
family case (it needs a family adapter: `authorization`, `tokens`, `resources`) or a legacy case (it reads
`TargetAdapter` members). Today's CLI reads a thin kit only through the generic HTTP target
(`src/targets/http-target.ts`), which supplies no family, no grant (no `issueEndpoint`, no preprovisioned grant),
no fixture hook and no lifecycle deployment. The kit mints no client grant (grants come only from the deployed
authorization-code entry, ROLE-MAP.md, which the suite cannot drive yet). Superseded prediction: the shim would supply an introspection
credential. The measured kit supplies the AS URL, owner token and owner-read scope only. Legacy cases were classified by the adapter members their test
file reads (a regex over `src/tests/*.ts`; 250 of 478 legacy case ids are built at run time and matched no file).

| Role | Family-only records | Legacy: needs a grant or selection | Legacy: needs a fixture hook | Legacy: config only | Legacy: file not found | Statement slots | Excluded / other party |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| authorization server | 475 | 22 | 14 | 60 | 118 | 25 | 2 not-tested, 1 declared, 1 scoped |
| resource server | 325 | 39 | 24 | 13 | 22 | 2 | 4 not-tested, 1 aggregate |

Product fact that changes the resource-server reads: DataConnect still refuses `PDPP-Version: 0.1` with HTTP 400
`unsupported_version` and selects its dated contract `2026-04-06` (`reference-implementation/server/index.ts:7886-7897`),
the Fail the 12-09 DataConnect report named (8.17-12, Core 2486). Reads the suite makes with that header fail or
block on it.

## Predicted counts

| Role | Pass | Fail | Not run / error / inconclusive | Pending statements | Admissions: required | satisfied | missing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| authorization server | 8 | 2 | about 680 | 25 | 718 | 8 | about 682 |
| resource server | 5 | 4 | about 415 | 2 | 430 | 5 | about 419 |
| client | not run | | | | 241 | 0 | not measured |

Why:

- **Authorization server, pass about 8**: metadata and discovery cases that read the AS metadata document and the
  introspection endpoint with the configured credential (the "config only" legacy group). The 17 passes of the
  12-09 fat-kit run were all token-family and authorization-family cases; none can run without the families.
- **Authorization server, fail about 2**: a metadata member Core requires that the product's metadata lacks
  (for example the grant-lifecycle endpoint, 8.4-1, which the 12-09 run failed through a family case; a legacy
  read of metadata may fail it too). Low confidence.
- **Resource server, pass about 5**: RS-16 (`8.5-3`, metadata published), the RS-11 alternate-identifier and
  unsupported-version cases (`8.17-5`, `8.17-14`), which passed in the 12-09 run as legacy cases and need only an
  owner token or no token.
- **Resource server, fail about 4**: `8.5-5` and `8.17-1` (advertised default version does not resolve at the query
  base; 12-09 legacy fails), the `8.0-1` aggregate, and one more version read. The version-selection case itself
  (RS-11a, 8.17-12) is a family case now, so its Fail is predicted Not run, not Fail.
- **Missing** is every required record that is not a pass, minus statement slots (pending), excluded records and the
  declared other-party record. Nearly all of it is one cause: no family adapter.
- **Client**: not measured; the plan count is reported.

Confidence: low on the exact pass and fail counts (plus or minus 10); high that missing is above 650 for the
authorization server and above 400 for the resource server, because 475 and 325 records have only family cases.
