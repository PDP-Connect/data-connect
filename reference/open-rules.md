## Vana passes | 5 rule(s)
fixture:deciding-observation
- authorization-server:7.15-13 [not-run] AS-42/advance-election-survives-declared-restore-until-original-ending@7.15-13 (last ha-r3)
- authorization-server:7.15-14 [not-run] AS-42/advance-election-survives-declared-restore-until-original-ending@7.15-14 (last ha-r3)
- authorization-server:7.15-16 [not-run] AS-42/advance-election-survives-declared-restore-until-original-ending@7.15-16 (last ha-r3)
- authorization-server:7.23-7 [not-run] AS-44/D1-in-flight-introspection-rechecks-history-at-takeover@7.23-7 (last ha-r2)
- authorization-server:P6-3 [not-run] AS-42/P6-advance-election-effective-at-expiry@P6-3 (last ha-r3)

## Vana passes | 3 rule(s)
control:owner-review.propose-retention
- authorization-server:6.16-1 [not-run] AS-45/owner-narrowing-does-not-accept-new-recipient-terms@6.16-1 (last ha-r2)
- authorization-server:6.16-4 [not-run] AS-45/owner-narrowing-does-not-accept-new-recipient-terms@6.16-4 (last ha-r2)
- authorization-server:6.16-5 [not-run] AS-45/owner-narrowing-does-not-accept-new-recipient-terms@6.16-5 (last ha-r2)

## Vana passes | 3 rule(s)
Authenticated owner review of the complete request: authenticated owner review
- authorization-server:6.R1090-5a [not-run] AS-6a/authorization-family-extension-purpose@6.R1090-5a (last ha-r3)
- authorization-server:6.R1090-5b [not-run] AS-6a/authorization-family-extension-purpose@6.R1090-5b (last ha-r3)
- authorization-server:AS-6b [not-run] AS-6a/authorization-family-extension-purpose@AS-6b (last ha-r3)

## Vana passes | 2 rule(s)
A second instance handle the AS issued to this client (the controls.otherSourceInstance member), to name beside the stream's own handle in one resources request. The two handles need not both be eligible: the rule counts the handles listed beside resources.
- authorization-server:7-1403-5 [not-run] AS-11a/authorization-family-canonical-resource-keys@7-1403-5 (last ha-r2)
- authorization-server:AS-11b [not-run] AS-11a/authorization-family-canonical-resource-keys@AS-11b (last ha-r2)

## Vana passes | 2 rule(s)
A launcher that offers the test fault store-version-unsupported (adapter contract sections 4.12 and 6.4)
- authorization-server:AS-21a [not-run] AS-21a/authorization-family-invalid-persisted-state-fails-closed@AS-21a (last ha-base)
- authorization-server:AS-21b [not-run] AS-21a/authorization-family-invalid-persisted-state-fails-closed@AS-21b (last ha-base)

## Vana passes | 1 rule(s)
control:declare
- authorization-server:6.15-13 [not-run] AS-30/minimum-refusal-withholds-private-identifiers@6.15-13 (last ha-base)

## Vana passes | 1 rule(s)
control:owner-review.propose-condition
- authorization-server:6.16-6 [not-run] AS-45/unrepresented-owner-condition-is-not-a-core-term@6.16-6 (last ha-r2)

## Vana passes | 1 rule(s)
fixture:completed-observation
- authorization-server:7-1739-3 [not-run] AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7-1739-3 (last ha-base)

## Vana passes | 1 rule(s)
control:lifecycleDeployment.open.restoreAuthoritativeHistory
- authorization-server:7.17-1 [not-run] AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.17-1 (last ha-base)

## Vana passes | 1 rule(s)
fixture:issued-grant-expiry
- authorization-server:7.2-7 [not-run] AS-45/grant-carries-reviewed-expiry@7.2-7 (last ful2)

## Vana passes | 1 rule(s)
openOwnerLifecycleMovableClock threw: the run could not start-again: The launcher's `up` ended (not-offered, exit 3) before it wrote $PDPP_ENV_FILE: [launch] not offered: configuration lifetimes.accessToken (the server has no setting for it)
- authorization-server:7.21-21b [error] 7.21-21b/lifecycle-query-quota-holds-under-movable-clock (last ha-r2)

## Vana passes | 1 rule(s)
fixture:closed-single-use-window-with-live-grant
- authorization-server:7.22-10 [not-run] AS-47/recovery-does-not-create-or-reopen-data-grant@7.22-10 (last ha-base)

## Vana passes | 1 rule(s)
Issuance, introspection and assessment paths after the grant's expiry: Decoded inactive, invalid_grant and expired lifecycle decisions and a decided answer on every other path; refresh returned HTTP 400; open: device-code exchange.
- authorization-server:AS-44c [inconclusive] AS-44c/token-family-expiry-yields-no-token (last ha-base)

## Vana passes | 1 rule(s)
A declared decoder (captures.ownerLifecycleView) with distinct captured sources for the facts for A mixed disconnect revokes both grants with each chosen held-data disposition.
- authorization-server:P1-3 [not-run] P1-3/owner-disconnect-applies-distinct-dispositions@P1-3 (last ha-r2)

## Vana not-run | 6 rule(s)
The owner's narrowing is the subject of this record, and Core 1250 only lets the AS offer it (MAY); the owner page did not carry the edit through to a decision.
- authorization-server:6.11-1a [not-run] AS-30a/authorization-family-field-and-time-minima@6.11-1a (last ha-r6)
- authorization-server:6.11-1b [not-run] AS-30a/authorization-family-field-and-time-minima@6.11-1b (last ha-r6)
- authorization-server:6.15-10 [not-run] AS-30a/authorization-family-field-and-time-minima@6.15-10 (last ha-r6)
- authorization-server:6.15-11 [not-run] AS-30a/authorization-family-field-and-time-minima@6.15-11 (last ha-r6)
- authorization-server:AS-30b [not-run] AS-30a/authorization-family-field-and-time-minima@AS-30b (last ha-r6)
- authorization-server:AS-30c [not-run] AS-30a/authorization-family-field-and-time-minima@AS-30c (last ha-r6)

## Vana not-run | 3 rule(s)
fixture:recovery-independent-owner-client-contrasts
- authorization-server:7.22-3 [not-run] AS-47/rejects-malformed-and-unapproved-recovery-details@7.22-3 (last ha-base)
- authorization-server:7.22-4 [not-run] AS-47/rejects-malformed-and-unapproved-recovery-details@7.22-4 (last ha-base)
- authorization-server:7.22-5 [not-run] AS-47/rejects-malformed-and-unapproved-recovery-details@7.22-5 (last ha-base)

## Vana not-applicable | 3 rule(s)
The package disconnect endpoint defined by extended access profile §5.6
- authorization-server:P1a-1 [not-run] P1a-1/package-delete-includes-ended-child (last ha-base)
- authorization-server:P1a-2 [not-run] P1a-2/package-delete-retry-preserves-recorded-child@P1a-2 (last ha-base)
- authorization-server:P1a-3 [not-run] P1a-2/package-delete-retry-preserves-recorded-child@P1a-3 (last ha-base)

## Vana not-applicable | 3 rule(s)
A route by which the operator ends a grant for a security reason (parameters.routes.securityEnd)
- authorization-server:P7-1 [not-run] P7-1/security-ending-preserves-owner-choice@P7-1 (last ha-r2)
- authorization-server:P7-2 [not-run] P7-1/security-ending-preserves-owner-choice@P7-2 (last ha-r2)
- authorization-server:P7-3 [not-run] P7-1/security-ending-preserves-owner-choice@P7-3 (last ha-r2)

## Vana not-run | 2 rule(s)
The final-review command needs reviewRead to return the final review's revision.
- authorization-server:6.15-12 [not-run] AS-30d/authorization-family-unmet-minimum-is-access-denied@6.15-12 (last ha-r2)
- authorization-server:AS-30d [not-run] AS-30d/authorization-family-unmet-minimum-is-access-denied@AS-30d (last ha-r2)

## Vana not-run | 2 rule(s)
A captured deployment ending-interface inventory and matching controls for every listed interface.
- authorization-server:7.15-9b [not-run] 7.15-9b/owner-ending-requires-per-grant-choices@7.15-9b (last ha-base)
- authorization-server:AS-41a [not-run] 7.15-9b/owner-ending-requires-per-grant-choices@AS-41a (last ha-base)

## Vana not-applicable | 2 rule(s)
control:lifecycleDeployment.open.wireTrace
- authorization-server:7.21-10 [not-run] AS-39/D2b-observed-assertion-audience-jti-and-replay@7.21-10 (last ha-base)
- authorization-server:7.21-11 [not-run] AS-39/D2b-observed-assertion-audience-jti-and-replay@7.21-11 (last ha-base)

## Vana not-run | 1 rule(s)
fixture:owner-temporal-explanation
- authorization-server:5.6-9 [not-run] AS-7/owner-review-shows-declared-budget-date-meaning@5.6-9 (last ha-r2)

## Vana not-run | 1 rule(s)
A decisive fixture response for Owner declined the only stream the request offered.
- authorization-server:6.11-2 [inconclusive] AS-30a/authorization-family-field-and-time-minima@6.11-2 (last ha-r6)

## Vana not-applicable | 1 rule(s)
An independently classified client registration inventory with synthetic private values
- authorization-server:6.R1041-1 [not-run] 6.R1041-1/authorization-family-public-client-discovery-matches-registration-inventory (last ha-r2)

## Vana not-run | 1 rule(s)
Refusal shown on the owner's page (reported upstream status 200) during the authorization.review step. No deciding response was captured.
- authorization-server:7-1398-4 [not-run] AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1398-4 (last ha-base)

## Vana not-run | 1 rule(s)
A signed statement of a person's reading of the captured text: whether the notice states what Core 1652 (Erasure) requires for delete: the scope and exceptions, the delivery and outage consequences and the time bounds; whether the notice states what Core 1652 (Erasure) requires for delete: the scope and exceptions, the delivery and outage consequences and the time bounds
- authorization-server:7.15-12 [not-run] P1-1/owner-disconnect-shows-complete-affected-set@7.15-12 (last ha-base)

## Vana not-run | 1 rule(s)
fixture:summary-component
- authorization-server:AS-39 [not-run] AS-39/token-family-retired-public-query-only@AS-39 (last ha-base)

## Vana not-applicable | 1 rule(s)
control:lifecycleDeployment.open.securityRevoke
- authorization-server:AS-46a [not-run] AS-46/P7-security-revocation-offers-later-disposition@AS-46a (last ha-base)

## Vana not-run | 1 rule(s)
A signed statement of a person's reading of the captured text: whether the owner's review before the final step states that keep leaves the client's existing copy usable under the old grant's surviving-use terms, including data the new grant does not cover (Core 1530); whether the owner's review before the final step states that delete makes the client delete its copy from the old grant, subject to the exclusions in Erasure (Core 1530)
- authorization-server:AS-46c [not-run] AS-46c/authorization-family-narrowing-by-revoke-and-reissue (last ha-base)

## Vana not-run | 1 rule(s)
Terminal decisions that distinguish hosted identity refusal from local policy denial (the mismatched identity: HTTP 401, code invalid_client; the policy-denied identity: HTTP 400, code cimd_fetch_failed; owner steps read: none).
- authorization-server:AS-50b [inconclusive] AS-50a/authorization-family-hosted-identity-and-policy@AS-50b (last ha-base)

## Vana not-run | 1 rule(s)
Independent inventory of client-visible transaction-status channels in the assessed scope
- authorization-server:AS-57b [not-run] AS-57a/authorization-family-matched-private-selection-variants@AS-57b (last ha-r2)

## Vana not-applicable | 1 rule(s)
control:lifecycleDeployment.open.issuePackage
- authorization-server:D1a-2 [not-run] AS-44/D1a-package-request-refused-so-no-fan-out@D1a-2 (last ha-r2)

## Vana not-run | 1 rule(s)
A declared decoder (captures.ownerLifecycleView) with distinct captured sources for the facts for The programmatic ending rejects empty, incomplete and invalid choices and accepts complete choices for the same grants.
- authorization-server:P1-2 [not-run] 7.15-9b/owner-ending-requires-per-grant-choices@P1-2 (last ha-base)

## Vana not-applicable | 1 rule(s)
control:lifecycleDeployment.open.exchanges
- authorization-server:P2-2 [not-run] AS-26/P2-package-sibling-remains-readable@P2-2 (last ha-r2)

## Vana passes | 3 rule(s)
rerun
- resource-server:8.L1969a [not-run] RS-26/projection-meaning-read-discloses-no-withheld-member@8.L1969a (last hb-b2a)
- resource-server:8.L2110g [not-run] RS-26/projection-meaning-read-discloses-no-withheld-member@8.L2110g (last hb-b2a)
- resource-server:RS-15c [not-run] RS-26/projection-meaning-read-discloses-no-withheld-member@RS-15c (last hb-b2a)

## Vana passes | 3 rule(s)
A deployment-provided complete inventory of installed extension profiles
- resource-server:8.L2060c [not-run] 8.L2060c/profile-keeps-exact-tombstone-and-evidence-shapes (last hb-b2a)
- resource-server:8.L2060d [not-run] 8.L2060d/profile-preserves-frozen-projection-and-required-refusals (last hb-b2a)
- resource-server:S12-extensions-2 [not-run] S12-extensions-2/registered-capability-is-advertised-and-independently-observed (last hb-b2a)

## Vana passes | 1 rule(s)
The product still holds a test record it was asked to remove (notes, the removal route answered 200; the owner read answered 200)
- resource-server:7-1469-1 [not-run] 7-1469-1/separated-grant-declaration-and-http-versions-are-independent (last hb-b2a)

## Vana passes | 1 rule(s)
A launcher that offers the test fault operator-receipt (adapter contract sections 4.12 and 6.4)
- resource-server:7.10-3 [not-run] 7.10-3/invalid-stored-time-operator-diagnostic (last hb-b2a)

## Vana passes | 1 rule(s)
adapter-error
- resource-server:8.13-5 [error] RS-23/owner-single-instance-read-allows-omitted-selector@8.13-5 (last hb-b2a)

## Vana passes | 1 rule(s)
fixture:emptied-floor-grant-served
- resource-server:8.3-16 [not-run] RS-30/separated-sparse-read-follows-frozen-introspected-floor@8.3-16 (last hb-b2a)

## Vana passes | 1 rule(s)
The response decided nothing about An observed successful read with a profile token on its protected endpoint. Run the case again once the server answers it.
- resource-server:8.L2045a [inconclusive] 8.L2045a/metadata-token-kinds-and-self-export-match-reads@8.L2045a (last hb-b2a)

## Vana passes | 1 rule(s)
The RS answered HTTP 403 to a read under a stored 0.1.0 grant whose StreamGrants carry no required_fields (the pre-lock shape), without the required 401 authorization_state.unsupported_legacy_shape classification.
- resource-server:8.L2419a [fail] 8.L2419a/co-located-reader-refuses-a-pre-lock-grant (last hb-b2a)

## Vana passes | 1 rule(s)
A launcher that offers the test fault record-store-fault (adapter contract sections 4.12 and 6.4)
- resource-server:8.L2432a [not-run] 8.L2432a/instrumented-internal-read-fault (last hb-b2a)

## Vana not-run | 3 rule(s)
rerun
- resource-server:4.3-7 [inconclusive] RS-26/projection-meaning-read-discloses-no-withheld-member@4.3-7 (last hb-b2a)
- resource-server:8.L2427a [inconclusive] RS-26/projection-meaning-read-discloses-no-withheld-member@8.L2427a (last hb-b2a)
- resource-server:RS-26b [inconclusive] RS-26/projection-meaning-read-discloses-no-withheld-member@RS-26b (last hb-b2a)

## Vana not-applicable | 3 rule(s)
The response decided nothing about A client freshness entry with a non-null last_success_at. Run the case again once the server answers it.
- resource-server:8.L2048a [inconclusive] 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2048a (last hb-b2a)
- resource-server:8.L2195a [inconclusive] 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2195a (last hb-b2a)
- resource-server:8.L2195e [inconclusive] 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2195e (last hb-b2a)

## Vana not-applicable | 3 rule(s)
The product still holds a test record it was asked to remove (notes, the removal route answered 200; the owner read answered 200)
- resource-server:8.L2187a [not-run] 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2187a (last hb-b2a)
- resource-server:8.L2197a [not-run] 8.L2197a/sync-session-repeats-its-freshness-snapshot@8.L2197a (last hb-b2a)
- resource-server:8.L2197b [not-run] 8.L2197a/sync-session-repeats-its-freshness-snapshot@8.L2197b (last hb-b2a)

## Vana not-run | 2 rule(s)
The owner's narrowing is the subject of this record, and Core 1250 only lets the AS offer it (MAY); the owner page did not carry the edit through to a decision.
- authorization-server:4.3-6a [not-run] AS-30a/authorization-family-field-and-time-minima@4.3-6a (last ha-r6)
- authorization-server:4.3-6b [not-run] AS-30a/authorization-family-field-and-time-minima@4.3-6b (last ha-r6)

## Vana not-run | 2 rule(s)
A disposable collection producer and independently controllable clock
- resource-server:RS-25b [not-run] RS-25b/uses-confirmed-successes-in-the-full-grant-scope (last hb-b2a)
- resource-server:RS-25c [not-run] RS-25c/client-freshness-opens-only-at-the-declared-boundary (last hb-b2a)

## Vana not-run | 1 rule(s)
input:statement-list
- authorization-server:4.3-5 [not-run] 4.3-5/owner-review-explains-envelope-identity-outside-fields@4.3-5 (last hb-b2a)

## Vana not-applicable | 1 rule(s)
The response decided nothing about A declared granularity and a readable last_success_at in client freshness. Run the case again once the server answers it.
- resource-server:8.10-6 [inconclusive] 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.10-6 (last hb-b2a)

## Vana not-applicable | 1 rule(s)
fixture:version-selected-cache-captures
- resource-server:8.17-20 [not-run] RS-11/reusable-versioned-representations-vary-by-contract@8.17-20 (last hb-b2a)

## Vana not-applicable | 1 rule(s)
fixture:collection-freshness-captures
- resource-server:8.5-4 [not-run] RS-25/freshness-capability-is-discoverable@8.5-4 (last hb-b2a)

## Vana not-applicable | 1 rule(s)
When the server's last collection really finished. The resources adapter's openCollectionTimeline member, which the RS-25 collection-freshness cases read; this case does not read it yet.
- resource-server:8.L2184a [not-run] 8.10-1/freshness-lists-each-authorized-instance-once@8.L2184a (last hb-b2a)

## Vana not-applicable | 1 rule(s)
Observation of 8.L2195d: independently captured in-scope successes and freshness on both sides of the later interval end
- resource-server:8.L2195d [not-run] 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2195d (last hb-b2a)

## Vana not-applicable | 1 rule(s)
Two collections run in a known order. The resources adapter's openCollectionTimeline member, which the RS-25 collection-freshness cases read; this case does not read it yet.
- resource-server:8.L2195f [not-run] 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2195f (last hb-b2a)

## Vana not-applicable | 1 rule(s)
fixture:completed-observation
- resource-server:RS-25d [not-run] RS-25/freshness-snapshot-survives-collection-between-sync-pages@RS-25d (last hb-b2a)

## Vana not-applicable | 1 rule(s)
A deployment-provided complete inventory of installed extension profiles
- resource-server:S12-extensions-1 [not-run] S12-extensions-1/extension-leaves-core-read-and-processing-authority-as-issued (last hb-b2a)

