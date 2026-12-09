# Data Connect conformance worklist (PDPP suite, report version 3)

Suite `d8681679ed4256398b2bf2665d38b09a034efb35` (branch `lane/int-b2-worklist-1209`); Data Connect `59a3fb480e7f3e2d68d46b1e4ee2cb23d505d113`; run in the suite sandbox with `--evidence-pack`; the same run twice gave identical verdicts for all 1,629 records. Exit code 1.

## Counts by verdict

| Verdict | v3 (this run) | v2 (last published, suite 3fe23437) |
|---|---|---|
| Pass | 26 | 32 |
| Warning | 4 | (none; advisory 0) |
| Fail | 36 | 57 |
| Inconclusive | 35 | (in Not verified) |
| Not run | 1010 | (in Not verified) |
| Error | 61 | (in Not verified) |
| Selected records | 1,172 | 1,249 in scope (incl. 68 optional) |
| Not verified (v2 word) | 1,106 = 35 + 1,010 + 61 | 1,082 |
| Not applicable | 387 (380 role, 7 capability) | 7 (+379 out of scope) |
| Uncovered | 70 (68 permission, 2 no duty) | 68 optional |

What moved since v2: Pass 32 to 26 (3 gained: S10-token-security-8, -9, S11-data-minimization-2; 9 lost, all now undecided because a pushed-request 400 is no longer read as a correct refusal: 6.8-2, 6.R1090-4, 6.R1090-6, AS-6a, SA-1, SA-1b, O7-1, AS-8, 8.L2054a). Fail 57 to 36: 34 stay Fail, 14 are now suite errors ("this record cannot judge", filed under the governing MUST), 7 are Not run (the suite blocks them on AS-1 instead of failing them), 2 Inconclusive, and 2 are new Fails (8.17-12, and its roll-up 8.0-1). The 8.17-13 false Fail from the 12-08 audit is now Inconclusive and is not a Fail.

## The version refusal: one Fail, 233 records folded under it

DC answers `PDPP-Version: 0.1` with 400 and selects a dated contract instead. v3 reports it as one Fail on 8.17-12 (Core 2486) and folds 233 Not run records under it (`blocked-by:8.17-12`; 229 have no other open reason). v2 counted about 254 (233 + 22 "not confirmed on HTTP 400"). Fixing it also settles the direct version Fails: 8.17-1, 8.5-5, 8.L2047a, 8.L2482a, 8.L2482c, 8.L2036a-c and the roll-up 8.0-1. One fix reopens 243 records for judgement. It does not make them pass: 8.17-10 and 8.17-11 need their own error shape, and the 233 will then show whatever DC does on those reads.

Each line: what to do, records it clears (a record can appear under two items and may need both), Core line. Counts are records the item makes judgeable or clears, not guaranteed passes.

## Product (Data Connect server)

- Serve the Core HTTP contract `0.1`: accept `PDPP-Version: 0.1`, answer an absent header as 0.1 with the `PDPP-Version` response field, publish `pdpp_provider_connect_version` "0.1", and check the token (401 challenge) before the version — clears 243 records — Core: 8.17-12 (Core 2486), 8.17-1 (2438), 8.5-5 (2047), 8.L2482a/c (2482), 8.L2036a-c (2036).
- Provide a disposable lifecycle deployment (controllable clock, backup/restore and crash hooks, owner ending with disposition) so lifecycle durability can be exercised — clears 157 records — Core: 6.8-20 (Core 1154), 6.8-21 (Core 1154), 6.8-22 (Core 1154) and 154 more.
- Offer, or deselect in the capability answers, the owner features DC lacks: grant expiry at review, review language, representative sessions, client-identity names, confidential clients and revocation metadata — clears 89 records — Core: 6.R1029-1 (Core 1029), 6.R1030-1 (Core 1030), 6.R1030-2 (Core 1030) and 86 more.
- Support the grant-lifecycle type and endpoint: advertise `pdpp_grant_lifecycle_endpoint` and the type in `authorization_details_types_supported`, and accept the lifecycle recovery request (today answered 400 as a malformed selection) — clears 61 records — Core: 7-1692-0 (Core 1692), 7.22-1 (1804), 8.4-1 (2022); AS-47 (1717).
- Accept an RFC 9126 pushed request: `POST /oauth/par` with a form body whose `authorization_details` is a JSON string (DC reads only a JSON array, so every suite-built pushed request answers 400 `invalid_authorization_details`); answer its errors as an OAuth `error` string, not the product envelope (6.12-25 reads "HTTP 400 without an OAuth error") — clears 59 records — Core: AS-1 (Core 2514), pushed-request rules (Core 1232).
- Return `authorization_details[].grant` as the complete immutable grant (grant_id, version, issued_at, subject, client, ...) in the token response; DC returns a flat summary — clears 40 records — Core: 7.3-2, 7.3-3 (Core 1415).
- Show the held-data disclosures on the final owner review (what happens to data after the grant ends, deletion, retention, outage, processors) — clears 12 records — Core: 6.R1286-1 to 6.R1299-1 (Core 1286-1299).
- Refuse what Core says to refuse on the direct authorization entry: a detail without `purpose_description` (outside Appendix A), mistyped time bounds, a stream with neither `fields` nor `view`, a `max_duration` not of the form PnD (the 400 on the suite's `time_range` also says bounds "must match format date-time"; confirm the date-typed bound case, RS-22a, is not an adapter manifest fault first) — clears 9 records — Core: 6.R1090-5a/b (Core 1090), 6.R1202-1 and 6.11-17 (1202), 6.R1210-1 (1210), 7.24-2/3 (1847).
- Make version errors exact: `invalid_request` with `param: "PDPP-Version"` for a malformed, quoted, empty or list-valued `PDPP-Version` (an empty value is accepted today) — clears 3 records — Core: 8.17-10, 8.17-11 (Core 2484).

## Adapter (this directory, `conformance/`) and the team's worksheet answers

- Supply record-read and producer fixtures: disposable record-read fixture, an empty append-only instance, owner-scope store, seeded streams, unrecognized-semantics stream, invalid-stored-time probe, resource references, provider actions — clears 123 records — Core: 4.2-1a (Core 274), 4.2-1b (Core 274), 4.2-4 (Core 278) and 120 more.
- Bind the selection fixture on the batch approval path (DC takes owner stream and field choices only there) and provision the suite's instance handle (`handle-a`) as a DC connection — clears 74 records — Core: 4.3-5 (Core 286), 4.6-8 (Core 402), 5.5-5 (Core 858) and 71 more.
- Bind declaration controls on `POST /connectors` (admit, publish next, submit exact document) — clears 36 records — Core: 4.2-3 (Core 278), 4.3-7 (Core 288), 4.3-8 (Core 288) and 33 more.
- Isolated eligibility, persisted authorization state, hosted-client IDs, extension inventory controls — clears 35 records — Core: 6.R1023-1 (Core 1023), 6.12-29 (Core 1236), 6.12-31 (Core 1236) and 32 more.
- Answer the capability worksheet (`pics.yaml`/`pixit.yaml`): par, processing-permission, signed-blob-redirect, evidence-profiles, live-passthrough, provenance-policy, ui-locales, views; the team states what DC supports, the suite then deselects or runs — clears 27 records — Core: 3.0-1 (Core 231), 4.7-25 (Core 455), 4.7-26 (Core 455) and 24 more.
- Assemble the separated-introspection fixture from the recorder captures and supply refresh-credential fixtures — clears 23 records — Core: 7.4-6 (Core 1435), 7.21-6 (Core 1713), 7-1714-0 (Core 1714) and 20 more.
- Send the owner's affirmative consent for an `ai_training` purpose (`ai_training_consented`) on the review the owner approves, and provision the `handle-a` instance (two traced refusals of `authorization.review`) — clears 8 records — Core: 6.8-24a (Core 1156), 6.8-24b (Core 1156), AS-36d (Core 2552) and 5 more.

## Programme / team input

- Provide the signed statement list (attested records) — clears 37 records — Core: 5.3-1 (Core 779), 5.3-1-mn (Core 779), 5.4-2 (Core 815) and 34 more.

## Suite (list for the parent; not changed in this lane)

- Type the 45 errors that name a developer fixture or control (restore fixture, durability statement, owner receipt view, ...) as Not run `fixture:`/`control:` instead of `suite-error`; 8.L2054b names a per-record verdict the case did not return — clears 45 records — Core: 7.23-2 (Core 1814), 7-1822-0 (Core 1822), 7.23-22b (Core 1826) and 42 more.
- Stop typing deterministic non-decisions as `rerun`: "HTTP 400 did not establish a terminal answer" (6 records), the version-duty ones (8.L2044a, 8.17-13, 8.17-18) and the missing-observation ones are not cleared by running again; use blocked-by or a fixture/control reason — clears 35 records — Core: 6.R1090-4 (Core 1090), 6.R1090-6 (Core 1090), 6.8-2 (Core 1126) and 32 more.
- Re-file the 16 "this record cannot judge" observations under their governing MUST records; most governing records already Fail (8.17-10, 7.3-2, 8.L2036a-c, AS-1 family), so no product work follows — clears 16 records — Core: 8.L2001a (Core 2001), 8.L2417b (Core 2417), 8.16-7 (Core 2434) and 13 more.

## Every Fail, classified

Genuine = a product behaviour Core text and the exchange both show. False = a suite or adapter fault. Confidence is high unless stated.

| Records | Verdict | Evidence |
|---|---|---|
| 8.17-12 | genuine | Explicit `PDPP-Version: 0.1` answered 400; DC selects a dated contract (the 12-08 note says the same). |
| 8.L2482c | genuine | Same exchange: explicit 0.1 returned 400 instead of selecting 0.1. |
| 8.L2482a | genuine | Absent header answered 200 without the 0.1 version field. |
| 8.5-5, 8.17-1, 8.L2047a | genuine | Metadata does not publish `pdpp_provider_connect_version` "0.1" and 0.1 cannot be selected. |
| 8.L2036a, 8.L2036b, 8.L2036c | genuine, medium | Challenged requests got 400 (version first) instead of the 401 Bearer challenge; likely cleared by the version fix, confirm on rerun. |
| 8.17-10, 8.17-11 | genuine | Quoted and list-valued versions answered 400 without `invalid_request` or `param: PDPP-Version`; empty value answered 200. |
| 8.0-1 | roll-up | Derived from the Section 8 Fails above; no separate work. The suite lists it as its own action. |
| AS-1 | genuine, medium-high | Valid pushed request answered 400 `invalid_authorization_details` while the direct entry accepted the same detail. DC `auth.ts` `isEnvelopeRequest` requires `authorization_details` to be an array, and a form body delivers a JSON string. (Suite note: AS-1 is a normative-statement record yet shows Fail.) |
| 6.R1090-5a, 6.R1090-5b | genuine | Direct entry plus owner approval issued a code for a detail without `purpose_description`. |
| 6.R1202-1, 6.11-17 | genuine | Direct entry issued codes for mistyped or reversed time bounds (3 of 8 and 7 of 8). |
| 6.R1210-1 | genuine | Direct entry issued a code for a stream with neither `fields` nor `view`. |
| 7.24-2, 7.24-3 | genuine, medium | 9 of 10 non-PnD `max_duration` forms were accepted; check the retention member reaches DC unchanged (the family sends the suite's own request). |
| 7.3-2, 7.3-3 | genuine, high | `buildGrantedAuthorizationDetail` returns a flat summary with no `grant` member (read in the pinned source). |
| 7-1692-0, 7.22-1, 8.4-1 | genuine | Metadata lacks `pdpp_grant_lifecycle_endpoint`, the lifecycle type and RFC 9396 `authorization_details_types_supported` (DC publishes only `pdpp_authorization_details_types_supported`). |
| 6.R1286-1 to 6.R1299-1 (11) | genuine, medium-high | The final review page carries one intro line and fact rows; the adapter withholds the observation if any other prose appears, and none does. |

No Fail is classified a suite or adapter false Fail. Two caveats: AS-1 depends on reading DC's PAR code rather than a live probe, and the suite shows AS-1 (a normative-statement record) as Fail with a second reason saying it cannot judge.

## Suite defects and observations (evidence for the parent)

- AS-1 is a normative-statement record yet reports Fail, with a second reason "this record cannot judge ... file it under the governing MUST" (record AS-1, case `AS-1/authorization-family-rar-envelope@AS-1`).
- 61 records are `error` / `suite-error`; 45 of them are a developer fixture or control (restore fixture, durability statement, owner receipt view; 8.L2054b names a per-record verdict that RS-16 did not return) and should be Not run with a `fixture:` or `control:` reason, owned by the developer.
- The 39 records blocked by AS-1 hide that the direct entry accepted the same request: only the pushed entry was refused. Per-entry attribution would show which entry fails.
- Deterministic non-decisions are typed `rerun`: the "HTTP 400 did not establish a terminal answer" records (6.R1090-4, 6.R1090-6, 6.8-2, AS-6a, SA-1, SA-1b), 8.17-13, 8.L2044a and 8.17-18 will give the same answer on every rerun. 8.17-13 is the former false Fail.
- No adapter member can carry the lifecycle-recovery request class (`acceptance-duties` has lifecycle-recovery/public for AS-47, Core 1717). DC's refusal of the recovery request (400, traced) reaches the suite as `product-answered:tokens.authorize` and cannot become a Fail on AS-47.
- Placeholder keys: `fixture:missinginput` (4 records) and `fixture:completed-observation` (49 records) carry no fixture name.
- A refused owner approval in the legacy token path (`AS-32/wildcard-token-response-carries-one-result`) is Not run `fixture:raw-token-response`, not an attributed refusal.
- Nine v2 Passes became undecided because a pushed-request 400 whose body is not an OAuth error no longer counts as a refusal; confirm that reading is intended for the refusal-only cases (6.R1090-4/-6, SA-1, SA-1b).

## Adapter changes made in this lane

- Every product call goes through `adapterStep` or `ProductAnswer`; `refused()` and `lastArrangementError` are gone; the product tests assert v3 verdicts (104 pass).
- `--evidence-pack` is passed by the launcher.
- `DC_TRACE=1` shows each refused arrangement step and its body on stderr (used to read the traces above).
- Not changed, listed above: the capability worksheet answers (the team states what DC supports), the batch-approval selection binding and the `ai_training` consent flag.
