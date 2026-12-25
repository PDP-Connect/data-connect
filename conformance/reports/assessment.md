# DataConnect measured against PDPP Core

Verdict: assessment incomplete (164 undecided: 164 need an action from the developer, 0 need the suite, 0 need the programme).

Core records: 820 pass, 0 fail, 167 not applicable.

Not run: 163 total (0 blocked by a fail, 1 need test affordances, 162 other).

Test affordances to bind in the kit (a record may need more than one):
| Records affected | Kit binding to add |
| ---: | --- |
| 1 | Bind `identities` |

| Role | Pass | Fail | Attested (maker statement) | Not measured |
| --- | ---: | ---: | --- | --- |
| authorization-server | 495 | 0 | 36 (0 reviewed, 36 not reviewed) | 81 (80 not run, 1 inconclusive, 0 error) |
| resource-server | 325 | 0 | 6 (0 reviewed, 6 not reviewed) | 41 (41 not run, 0 inconclusive, 0 error) |

## Failures

No selected record failed.

## Build

DataConnect 90a8f090ce7d7d7d86b9f43fc7c9a9daebd5651f, measured with the PDPP conformance suite at 1862acfcc8789d6d91f279916e927721e0624a64. [assessment.json](assessment.json) holds the result and the evidence for every rule.

Known differences from the standard: [conformance/v3/README.md](../v3/README.md#known-differences-from-the-standard).

## Attested, not measured

No test can observe these 42 rules. Tim Nunamaker, Protocol Engineer, Open Data Labs, answers for them until 2027-03-25. AI models wrote the statements and compared them with the code; no person checked the code. The texts are in [statements/signed/statements.json](../statements/signed/statements.json).

4.11-7, 5.10-7, 5.3-7, 5.6-11, 5.6-8, 6.11-14, 6.11-17, 6.11-6, 6.12-23, 6.12-32, 6.16-17, 6.R1069-2, 6.R1202-1, 6.R1286-1, 6.R1288-1, 6.R1291-1, 6.R1292-1, 6.R1293-1, 6.R1294-1, 6.R1297-1, 6.R1298-1, 6.R1299-1, 7-1398-5, 7.12-2, 7.15-12, 7.2-14, 7.22-7, 7.23-15, 8.14-3, 8.17-9, 8.3-11, AS-11a, AS-11c, AS-27b, AS-29a, AS-2c, AS-30e, AS-45, AS-56c, RS-2a, S10-revocation-17, S10-token-security-5

## Not offered

DataConnect does not have these optional features, so the tests for them do not apply. The same signer declares this. The counts above still list these rules as not run.

- blob-range (1 test)
- evidence-profiles (4 tests)
- history-compaction (2 tests)
- identifier-election (4 tests)
- introspection-cache (9 tests)
- provider-actions (4 tests)
- rate-limit (2 tests)
- representative-approval (9 tests)
- self-contained-jwt (1 test)
- signed-blob-redirect (7 tests)

## Open: 122 rules neither measured nor attested

These rules have no answer. That is not a pass and not a found failure: the test setup cannot show them yet, the statement did not hold in every case, or DataConnect does not offer the feature.

| Rule | Core line | Why |
| --- | ---: | --- |
| 4.11-2 | 589 | Requires two independently scoped owner tokens over the same disposable reference. |
| 4.3-5 | 286 | Not signed: the page for an assistant shows the sentence about identifiers only beside fields that the owner can leave out. |
| 4.4-2 | 294 | Matched populated and zero-output comparisons for both exact effective scopes. |
| 4.7-15 | 449 | A matched 403 field_not_granted trace and a distinct same-build, same-fixture, same-scope granted control observing both lookups. |
| 4.7-8a | 443 | DataConnect does not offer this feature (see above). |
| 4.7-8b | 443 | DataConnect does not offer this feature (see above). |
| 5.6-10 | 883 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 5.6-12 | 884 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 5.6-5 | 877 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 5.6-6 | 877 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 5.6-9 | 882 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 6.12-2 | 1216 | DataConnect does not offer this feature (see above). |
| 6.12-22 | 1232 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 6.12-5 | 1220 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 6.12-6 | 1220 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 6.15-18 | 1270 | Requires the deployment to serve fixture_events as not complete before the completion. |
| 6.16-1 | 1274 | A review or decision route that carries the owner's proposed retention ({ownerConditions}) |
| 6.16-15 | 1284 | The with-retention final review display was not captured. The grant does not stand in for it. |
| 6.16-16 | 1284 | The with-retention final review display was not captured. The grant does not stand in for it. |
| 6.16-4 | 1276 | A review or decision route that carries the owner's proposed retention ({ownerConditions}) |
| 6.16-5 | 1276 | A review or decision route that carries the owner's proposed retention ({ownerConditions}) |
| 6.16-6 | 1278 | A review or decision route that carries the owner's proposed condition ({ownerCondition}) |
| 6.L1032-1 | 1032 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 6.R1030-2 | 1030 | A read of the retained consent record or the issued grant that the approval produced |
| 6.R1032-1 | 1032 | A registered client in each requester identity state: one with a positive registry trust signal, one without |
| 6.R1033-1-m | 1033 | A registered client in each requester identity state: one with a positive registry trust signal, one without |
| 6.R1033-2 | 1033 | A registered client in each requester identity state: one with a positive registry trust signal, one without |
| 6.R1034-1 | 1034 | A registered client in each requester identity state: one with a positive registry trust signal, one without |
| 6.R1041-1 | 1041 | An independently classified client registration inventory with synthetic private values |
| 6.R1051-2 | 1051 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 6.R1069-1 | 1069 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 6.R1290-1 | 1290 | Not signed: when an assistant asks, the page says that it did not say how long it keeps the data, and not that it may keep the data until a deletion request. |
| 7-1390-10 | 1390 | DataConnect does not offer this feature (see above). |
| 7-1390-11 | 1390 | DataConnect does not offer this feature (see above). |
| 7-1390-5 | 1390 | DataConnect does not offer this feature (see above). |
| 7-1390-8 | 1390 | DataConnect does not offer this feature (see above). |
| 7.12-3 | 1530 | Not signed: the words that the test captures for keep leave out the server's sentence about data that another access does not cover. |
| 7.15-9b | 1576 | A captured deployment ending-interface inventory and matching controls for every listed interface. |
| 7.2-7 | 1411 | The issued grant carries no expiry and no surface shows one, so no specified expiry was observed. |
| 7.21-10 | 1715 | No passive record reader for lifecycle requests, decisions and credential records. |
| 7.21-11 | 1715 | No passive record reader for lifecycle requests, decisions and credential records. |
| 7.23-1 | 1814 | No structured owner durability statement from the one-disk topology's owner surface. |
| 7.23-18 | 1824 | A deciding observation of a restore path the deployment declares detected; this case restores a path it does not detect. |
| 7.23-2 | 1814 | No declared detected path was exercised |
| 7.23-20 | 1825 | A deciding observation of a restore path the deployment declares detected; this case restores a path it does not detect. |
| 7.23-21 | 1825 | A deciding observation of a restore path the deployment declares detected; this case restores a path it does not detect. |
| 7.23-30 | 1828 | The owner's durability statement as the product serves it |
| 7.23-31 | 1828 | The owner's durability statement as the product serves it |
| 7.23-32 | 1828 | The owner's durability statement as the product serves it |
| 7.23-33 | 1828 | No durability statement was read from the owner surface. |
| 7.23-37 | 1829 | DataConnect does not offer this feature (see above). |
| 7.23-7 | 1819 | A deciding observation of a restored store (the other half of the sentence), which the restore cases make; no replica exists to observe here, so the replica half of the sentence does not apply. |
| 7.23-9 | 1819 | An independently captured owner response stating whether history is current |
| 7.4-2b | 1429 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 7.4-4 | 1433 | DataConnect does not offer this feature (see above). |
| 7.4-5 | 1433 | DataConnect does not offer this feature (see above). |
| 8.10-8 | 2187 | The resource server's statement of whether it can establish safely which collections are relevant to a stream; a null last_success_at and a timestamp both conform on the wire, so only that statement shows a violation. |
| 8.12-11 | 2239 | Each requested category needs a matched refusal, complete same-build trace, and a separate same-fixture lookup control. |
| 8.13-3 | 2336 | Each requested category needs a matched refusal, complete same-build trace, and a separate same-fixture lookup control. |
| 8.2-1 | 1975 | DataConnect does not offer this feature (see above). |
| 8.2-10 | 1985 | DataConnect does not offer this feature (see above). |
| 8.2-11 | 1985 | DataConnect does not offer this feature (see above). |
| 8.2-2 | 1977 | DataConnect does not offer this feature (see above). |
| 8.2-3 | 1977 | DataConnect does not offer this feature (see above). |
| 8.2-4 | 1979 | DataConnect does not offer this feature (see above). |
| 8.2-5 | 1979 | DataConnect does not offer this feature (see above). |
| 8.2-6 | 1981 | DataConnect does not offer this feature (see above). |
| 8.2-7 | 1983 | DataConnect does not offer this feature (see above). |
| 8.2-8 | 1983 | DataConnect does not offer this feature (see above). |
| 8.2-9 | 1985 | DataConnect does not offer this feature (see above). |
| 8.3-21 | 2018 | DataConnect does not offer this feature (see above). |
| 8.L1960a | 1960 | Owner credentials that differ from the store's owner in one scope dimension, each with a record it reads |
| 8.L1960b | 1960 | A decoded owner list of the client grants held for the store, read before and after the owner read |
| 8.L2002b | 2002 | An owner token to introspect on the resource server's channel, with the owner's own connection list read by a route other than introspection. |
| 8.L2006a | 2006 | An owner token to introspect on the resource server's channel, with the owner's own connection list read by a route other than introspection. |
| 8.L2184a | 2184 | When the server's last collection really finished. The resources adapter's openCollectionTimeline member, which the RS-25 collection-freshness cases read; this case does not read it yet. |
| 8.L2195d | 2195 | Observation of 8.L2195d: independently captured in-scope successes and freshness on both sides of the later interval end |
| 8.L2195f | 2195 | Two collections run in a known order. The resources adapter's openCollectionTimeline member, which the RS-25 collection-freshness cases read; this case does not read it yet. |
| 8.L2234a | 2234 | Not signed: the text does not yet hold for approving an assistant or signing in from another device. |
| 8.L2236a | 2236 | An owner query scope fixture with independently scoped owner credentials |
| 8.L2247a | 2247 | The target supplies no owner credentials varying just subject or effective scope, and no equivalent view. |
| 8.L2259c | 2259 | An owner query scope fixture with independently scoped owner credentials |
| 8.L2362a | 2362 | The target supplies no independently bound owner blob scope and one-dimension controls. |
| 8.L2431a | 2431 | DataConnect does not offer this feature (see above). |
| 8.L2431b | 2431 | DataConnect does not offer this feature (see above). |
| 8.L2498c | 2498 | Not signed: an app whose access has version 0.2.0 can filter records, and those replies still say 0.1. |
| AS-23a | 2539 | DataConnect does not offer this feature (see above). |
| AS-23b | 2539 | DataConnect does not offer this feature (see above). |
| AS-23c | 2539 | DataConnect does not offer this feature (see above). |
| AS-28b | 2544 | A reading of whether the review's relative wording ("ago") is a relative label for the time bounds, and whether the AS verified it for them: the owner-visible text carries it. |
| AS-31a | 2547 | Not signed: when an assistant asks, the server sets the purpose, because the request names none. |
| AS-39 | 2555 | AS-39 passes only with its component 7.21-1, which this report does not include AS-39 passes only with its component 7-1692-0, which this report does not include AS-39 passes only with its component 7.21-15, which this report does not inclu… |
| AS-41a | 2557 | A captured deployment ending-interface inventory and matching controls for every listed interface. |
| AS-44a | 2560 | The owner's history read |
| AS-44d | 2560 | The owner's history read |
| AS-46a | 2562 | No security revocation and owner display probes. |
| AS-46c | 2562 | Not signed: the words that the test captures for keep leave out the server's sentence about data that another access does not cover. |
| AS-50b | 2566 | Terminal decisions that distinguish hosted identity refusal from local policy denial (the mismatched identity: HTTP 401, code invalid_client; the policy-denied identity: HTTP 400, no refusal code read; owner steps read: HTTP 400 with no red… |
| AS-53c | 2569 | Not signed: details that are not JSON, or not a list, get invalid_request and not the error that Core names. |
| AS-56a | 2572 | This duty needs review of the captured page: wording about that ordinary access confers no independent-recipient disclosure authority was not recognized. |
| AS-56b | 2572 | This duty needs review of the captured page: wording about the distinction for processors acting on the app's behalf was not recognized. |
| AS-7a | 2520 | Not signed: the captured summary shows the end date that the server enforces among the app's own declarations, and 6.R1069-1 asks the same question. |
| D1a-2 | 2686 | The AS granted the two details as one package, so packages are offered: a package fan-out restore control decides this duty. |
| D1a-6 | 2686 | DataConnect does not offer this feature (see above). |
| D4-10 | 2689 | The owner's history read |
| D4-2 | 2689 | The owner's durability statement as the product serves it |
| D4-9 | 2689 | The owner's history read |
| P1a-1 | 2667 | The package disconnect endpoint defined by extended access profile §5.6 |
| P1a-2 | 2667 | The package disconnect endpoint defined by extended access profile §5.6 |
| P1a-3 | 2667 | The package disconnect endpoint defined by extended access profile §5.6 |
| P2-2 | 2668 | A recorded read of the unaffected package child beside its permitted answer. |
| P3-1 | 2669 | Not signed: the words that the test captures for keep leave out the server's sentence about data that another access does not cover. |
| P7-1 | 2673 | A route by which the operator ends a grant for a security reason (parameters.routes.securityEnd) |
| P7-2 | 2673 | A route by which the operator ends a grant for a security reason (parameters.routes.securityEnd) |
| P7-3 | 2673 | A route by which the operator ends a grant for a security reason (parameters.routes.securityEnd) |
| RS-21c | 2600 | The target supplies no restricted owner scope for the outside-instance comparison. |
| RS-23b | 2602 | The target supplies no comparable local and foreign-source reference witnesses. |
| RS-25b | 2604 | A disposable collection producer and independently controllable clock |
| RS-25c | 2604 | A disposable collection producer and independently controllable clock |
| RS-25d | 2604 | Requires a paged sync and a new same-scope session after independent fixture collection. |
| RS-28b | 2607 | DataConnect does not offer this feature (see above). |
| RS-9a-lookup-order | 2587 | The resource server's statement of the order in which it looks a record up and refuses a client filter; the wire shows the filter refused first, but a product that looked the record up and ignored the result draws the same refusals, so only… |
