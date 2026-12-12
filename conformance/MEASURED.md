# DataConnect conformance measurement

One full run on `pdpp-conf-offload-kit-r2-1212061551` from 06:19:31 to 06:19:50 UTC on 2026-12-12. The suite exited 1.
The retained output lives under `~/.local/state/pdpp-conformance/after-vana/evidence/kit-r2-1212/data-connect/`.
`run.log` records the interval and exit. `launch-up.json` records the measured checkout.

| Input | Pin |
| --- | --- |
| Kit | `fb41d5f25e65fa7475f703a437466c12461211f6` |
| Product source | `a08082af786a925b5d6e6de7af79af7888a2eec9` (`PDPP_PRODUCT_COMMIT` in `suite.env`) |
| Suite | `674ebef1a269160e0b101b36c7b8a2f4a6b8ad11` (`PDPP_SUITE_COMMIT` in `suite.env`) |

The stand-in launcher driver and generic HTTP target configuration are retained alongside the evidence.
The throwaway instance loaded fixtures through the owner's ingest route after sign-in and device approval.
The launcher supplied no introspection credential. The generic target exposed no introspection, grant,
or lifecycle fixture that could substitute for missing product evidence.

## Required records

The denominators come from `required.json`, admission status from `admissions.json`, and verdicts from
`assessment.json`. `scoreboard.txt` shows the calculation and groups missing records by the suite's reason codes.
`expected.json` was regenerated from this run with the suite's `check-expectations.ts`.

| Role | Required | Satisfied | Missing | Pending statements | Other party | Excluded | Record verdicts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Authorization server | 718 | 0 | 690 | 25 | 1 | 2 | 715 Not run, 2 uncovered, 1 not applicable |
| Resource server | 430 | 0 | 424 | 2 | 0 | 4 | 423 Not run, 4 uncovered, 3 fail |

Both required-record scoreboards match the first run. The suite found neither role eligible for registration.
The client role was outside the run. See the kit's [gaps](README.md#gaps) for missing controls.

## Resource-server discovery finding

The suite reports failures on records `8.5-1`, `8.5-3` and aggregate `8.0-1` in `assessment.json`.
Its check requires the advertised `pdpp_provider_connect_version` to equal `"0.1"`
(`packages/conformance-suite/src/tests/resource-family-access.ts:1948-1967`, `spec-core.md:2047` at the suite pin).
The resource endpoint returned HTTP 200 with the following selected fields. The full wire response is in
`evidence/private/exchanges.json` under `legacy:RS-16/protected-resource-metadata-published`.

```json
{
  "resource": "http://localhost:49539",
  "authorization_servers": [
    "http://127.0.0.1:34541"
  ],
  "pdpp_core_query_base": "http://localhost:49539/v1",
  "pdpp_provider_connect_version": "draft-2026-04-16",
  "pdpp_self_export_supported": true,
  "pdpp_token_kinds_supported": [
    "owner",
    "client"
  ]
}
```

The same response advertises a `localhost` resource and query base while the suite fetched the endpoint
at `127.0.0.1`. The three recorded failures concern the published contract version.
