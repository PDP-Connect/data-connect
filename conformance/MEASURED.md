# DataConnect conformance measurement

The fixture run started at 06:57:24 UTC and ended at 06:58:37 UTC on 2026-12-12 with suite exit 1.
[run.log](measured/7862783bd3c1/run.log) records the interval and exit. [build-provenance.json](measured/7862783bd3c1/build-provenance.json)
and [launch-up.json](measured/7862783bd3c1/launch-up.json) identify the measured checkout.

| Input | Pin |
| --- | --- |
| Kit | `7862783bd3c11ffe3490559d00f417297f171289` |
| Product source | `a08082af786a925b5d6e6de7af79af7888a2eec9` (`PDPP_PRODUCT_COMMIT` in `suite.env`) |
| Suite | `674ebef1a269160e0b101b36c7b8a2f4a6b8ad11` (`PDPP_SUITE_COMMIT` in `suite.env`) |

Run `conformance/run.sh` from the measured commit as shown in [README.md](README.md).
The compatibility runner, generic HTTP target and fixtures are under [legacy-runner/](legacy-runner/).
The throwaway instance loaded fixtures through the owner's ingest route after sign-in and device approval.
The launcher supplied no introspection credential. The generic target exposed no introspection, grant,
or lifecycle fixture that could substitute for missing product evidence.

## Required records

[required.json](measured/7862783bd3c1/required.json) supplies the denominators and [admissions.json](measured/7862783bd3c1/admissions.json)
gives admission status. [assessment.json](measured/7862783bd3c1/assessment.json) supplies the verdicts and
[scoreboard.txt](measured/7862783bd3c1/scoreboard.txt) shows the counts by reason.

| Role | Required | Satisfied | Missing | Pending statements | Other party | Excluded | Record verdicts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Authorization server | 718 | 0 | 690 | 25 | 1 | 2 | 715 Not run, 2 uncovered, 1 not applicable |
| Resource server | 430 | 0 | 424 | 2 | 0 | 4 | 423 Not run, 4 uncovered, 3 fail |

Both required-record scoreboards match the previous run. Its expectation file differs only in the target-version
hash because DataConnect identifies the target by the measurement commit. The suite matched 449 case outcomes
and 764 clause results against the [expectation for this measurement](measured/7862783bd3c1/expected.json).
See [expected-check.txt](measured/7862783bd3c1/expected-check.txt) and the [comparison with the prior expectation](measured/7862783bd3c1/previous-expectation-check.txt). The suite found neither role eligible for registration.
The client role was outside the run. See the kit's [gaps](README.md#gaps) for missing controls.

## Resource-server discovery finding

The suite reports failures on records `8.5-1`, `8.5-3` and aggregate `8.0-1` in `assessment.json`.
Its check requires the advertised `pdpp_provider_connect_version` to equal `"0.1"`
(`packages/conformance-suite/src/tests/resource-family-access.ts:1948-1967`, `spec-core.md:2047` at the suite pin).
The resource endpoint returned HTTP 200 with the following selected fields. The paired wire request and response are in
[exchanges.json](measured/7862783bd3c1/evidence/private/exchanges.json) under `legacy:RS-16/protected-resource-metadata-published`.

```json
{
  "resource": "http://localhost:59705",
  "authorization_servers": [
    "http://127.0.0.1:38807"
  ],
  "pdpp_core_query_base": "http://localhost:59705/v1",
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

The retained files contain fixture data. The suite's own redaction remains in its summary views. The artifact
check found no bearer token, cookie or key to replace. The launcher environment, per-run target configuration
and fixture server state stay outside the retained evidence.
