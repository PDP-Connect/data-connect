# Assessment: sha256:7474e9be66d8c93fdd12b6a3d59f0f244e6f30320cf4bb6d79172584713fb132 vsha256:e32794d28d9073ca865ae6648b014b67e5fa3ffef2ba54fed85b2f9d9bb25fd2
Limits: The product is assessed over its HTTP routes, with owner steps taken through its open-owner mode (no owner password)., Resource reads go through a local relay that maps the cast's instance handles to the handles the product assigned, and the product's origin to the relay's. Evidence shows the aliased handles., Owner reads through the relay carry the product's owner scope parameter (connector\_id), which the cases do not know., Each resource case runs on a fresh source with two connections, so no case sees another's writes., The product has no controllable clock and no crash or restart hook; cases that need them read Not verified.  
Suite: pdpp-conformance-suite 0.2.0, revision d8681679ed4256398b2bf2665d38b09a034efb35  
Core: PDPP Core v0.1.0 locked text (27 October 2026) (2553c73117642b8038fbe9807e65ac327763d87c)  
Verdict: at least one selected record failed  
Records: 1629 in the catalogue; 26 pass, 4 warning, 36 fail, 35 inconclusive, 1010 not run, 61 error  
Record passes: 26 whole, 0 scoped (service part)  
Record fails: 36; warnings: 4 recommended (SHOULD; a missed recommendation does not decide the verdict)  
A pass means every tested example passed. The Tested on list names the examples for each sampled pass.  
“Testing cannot guarantee conformance to a specification since it detects errors rather than their absence.” (ISO/IEC 9646-1 / ITU-T X.290, https://www.itu.int/rec/dologin\_pub.asp?lang=e&amp;id=T-REC-X.290-199504-I%21%21PDF-E&amp;type=items)  
Scope: not applicable 7 by capability and 380 by role; uncovered 0 with no case, 2 stating no duty, 68 permissions  
Duties of another party in this deployment: 1 (counted apart from pass, fail and not applicable; never a pass)  

Required assertions  

resource-server: pass 7, scoped pass 0, warning 0, fail 12, inconclusive 11, not run 389, error 11, not applicable 0, other party 0, uncovered 0, attested 0  
NOT RUN · 4.7-14a · Core line 449 · 4.7-14a/explicit-fields-syntax-before-stream  
  Core: For an explicit request field set Q, the RS MUST validate request syntax, resolve the active grant, and authorize the stream before comparing Q with G.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-14b · Core line 449 · 4.7-14b/active-grant-before-field-comparison  
  Core: For an explicit request field set Q, the RS MUST validate request syntax, resolve the active grant, and authorize the stream before comparing Q with G.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-14c · Core line 449 · 4.7-14c/stream-before-field-comparison  
  Core: For an explicit request field set Q, the RS MUST validate request syntax, resolve the active grant, and authorize the stream before comparing Q with G.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-1 · Core line 2579 · RS-1/query-endpoints-and-owner-delete  
  Core: Implements the query endpoints defined in Section 8: list streams, get stream metadata, list records, get a single record, get a blob, delete a record (owner-authenticated).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2071a · Core line 2071 · 8.L2071a/stream-list-counts-match-token-scope  
  Core: Returns streams with record counts, scoped by token kind: for a client token, the streams present in the resolved authorization context; for an owner token, the streams in the subject-scoped data store the owner token is scoped to.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-2a · Core line 2580 · RS-2a/grant-constraints-bound-every-read@RS-2a  
  Core: Enforces grant constraints on every client request: stream membership, explicit instance handles, frozen \`time\_constraint\`, \`fields\` allowlist, \`required\_fields\`, frozen \`sort\_field\`, and \`resources\` filter.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1959b · Core line 1959 · RS-2a/grant-constraints-bound-every-read@8.L1959b  
  Core: Verifies that the requested stream appears in the grant's \`streams\` list.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1962a · Core line 1962 · RS-2a/grant-constraints-bound-every-read@8.L1962a  
  Core: If all checks pass, returns records filtered accordingly.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-2b · Core line 2580 · RS-2b/each-disclosure-under-one-grant@RS-2b  
  Core: Authorizes each disclosure under one grant and never combines the constraints of different grants.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-2a · Core line 2580 · RS-2b/each-disclosure-under-one-grant@RS-2a  
  Core: Enforces grant constraints on every client request: stream membership, explicit instance handles, frozen \`time\_constraint\`, \`fields\` allowlist, \`required\_fields\`, frozen \`sort\_field\`, and \`resources\` filter.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-5b · Core line 2583 · RS-5b/client-request-predicates-rejected@RS-5b  
  Core: For client tokens in v0.1, rejects request-time predicate filters and enforces the frozen grant constraints.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1967a · Core line 1967 · RS-5b/client-request-predicates-rejected@8.L1967a  
  Core: In v0.1, client-token reads do not have request-time predicate filters (see List records below); the resource server enforces the frozen grant constraints and rejects a client request-time predicate filter rather than evaluating it.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2234a · Core line 2234 · RS-5b/client-request-predicates-rejected@8.L2234a  
  Core: Client-token requests that contain any exact or range \`filter\[...\]\` parameter MUST be rejected with HTTP 400 \`invalid\_request\` before the RS consults current SourceDeclaration or serving metadata.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2234b · Core line 2234 · RS-5b/client-request-predicates-rejected@8.L2234b  
  Core: This rejection applies regardless of whether the field or operator would otherwise be declared.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2221a · Core line 2221 · RS-5b/client-request-predicates-rejected@8.L2221a  
  Core: Client-token requests MUST reject exact and range forms in v0.1.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-6 · Core line 2584 · RS-6/structured-errors@RS-6  
  Core: Returns structured errors as defined in Section 8 (unified error table).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1963a · Core line 1963 · RS-6/structured-errors@8.L1963a  
  Core: If any check fails, returns a structured error (see Errors below).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2384a · Core line 2384 · RS-6/structured-errors@8.L2384a  
  Core: Every 4xx or 5xx response whose HTTP semantics permit a body returns a structured error.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2414a · Core line 2414 · RS-6/structured-errors@8.L2414a  
  Core: Malformed request parameter, mutually exclusive parameters, or a malformed \`PDPP-Version\` field.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2418a · Core line 2418 · RS-6/structured-errors@8.L2418a  
  Core: Missing, invalid, or inactive access token.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2422a · Core line 2422 · RS-6/structured-errors@8.L2422a  
  Core: Stream not in grant.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2429a · Core line 2429 · RS-6/structured-errors@8.L2429a  
  Core: Stream, instance, or record not found.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2434b · Core line 2434 · RS-6/structured-errors@8.L2434b  
  Core: The structured error code is \`authentication\_error\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2500a · Core line 2500 · RS-6/structured-errors@8.L2500a  
  Core: Every response includes a \`Request-Id\` header for debugging.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2416a · Core line 2416 · 8.L2416a/owner-current-field-error  
  Core: Owner-token current-capability read requests a field absent from the current stream schema.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2416b · Core line 2416 · 8.L2416b/client-field-errors@8.L2416b  
  Core: Never use this code to classify a client field outside its grant.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2420a · Core line 2420 · 8.L2416b/client-field-errors@8.L2420a  
  Core: A well-formed client \`fields\` request includes names outside the grant.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-9a · Core line 2587 · RS-9a/filter-rejected-before-declaration@RS-9a  
  Core: Rejects client-token exact and range \`filter\[...\]\` parameters with 400 \`invalid\_request\` before consulting current declaration metadata; owner-token current-capability reads MAY retain declared filter behavior.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-9a-lookup-order · Core line 2587 · RS-9a/filter-rejected-before-declaration@RS-9a-lookup-order  
  Core: Rejects client-token exact and range \`filter\[...\]\` parameters with 400 \`invalid\_request\` before consulting current declaration metadata; owner-token current-capability reads MAY retain declared filter behavior.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-10 · Core line 2589 · RS-10/unknown-parameters-and-shapes-rejected@RS-10  
  Core: Rejects unknown query parameters and unsupported query shapes with 400 instead of silently ignoring them.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2230b · Core line 2230 · RS-10/unknown-parameters-and-shapes-rejected@8.L2230b  
  Core: Unknown query parameters and unsupported query shapes MUST be rejected with HTTP 400 and MUST NOT be silently ignored.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2259a · Core line 2259 · RS-10/unknown-parameters-and-shapes-rejected@8.L2259a  
  Core: Expansion: A client-token expansion request is rejected with 400 \`invalid\_request\` before declaration lookup.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2334c · Core line 2334 · RS-10/unknown-parameters-and-shapes-rejected@8.L2334c  
  Core: Owner-token current-capability reads support \`expand\[\]\`; client-token requests reject it in v0.1 before declaration lookup.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2222a · Core line 2222 · RS-10/unknown-parameters-and-shapes-rejected@8.L2222a  
  Core: Client-token records requests MUST reject \`view\`; clients use explicit \`fields\` or the field projection already frozen into the grant.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2224a · Core line 2224 · RS-10/unknown-parameters-and-shapes-rejected@8.L2224a  
  Core: Client-token requests MUST reject this parameter in v0.1.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2225a · Core line 2225 · RS-10/unknown-parameters-and-shapes-rejected@8.L2225a  
  Core: Client-token requests MUST reject this parameter in v0.1.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
CASE FAIL (record: ERROR) · RS-11a · Core line 2590 · RS-11a/version-selection-and-rejection@RS-11a  
  Core: Implements \[API versioning\](\#api-versioning): supports the exact \`0.1\` contract, selects it for an absent header, rejects malformed or unsupported values without fallback, reports the selected contract in responses, and publishes the matching default in protected resource metadata.  
  Detail: An absent PDPP-Version returned 200 without the expected version. An explicit 0.1 returned 400. 0.1.0 refusal named undefined as the param, not PDPP-Version. v0.1 refusal named undefined as the param, not PDPP-Version. "\\"0.1\\"" returned 400, not 400 invalid\_request. "" returned 200, not 400 invalid\_request. "0.1, 0.1" returned 400, not 400 invalid\_request. The malformed-version error did not name PDPP-Version. The malformed-version error did not name PDPP-Version. "" was not refused or carried protected record data. Protected resource metadata did not publish pdpp\_provider\_connect\_version "0.1".  
  Evidence: An absent PDPP-Version returned 200 without the expected version. (source: PDPP-Version absent on a client read)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 200; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: true; next sync token present: false (source: PDPP-Version absent on a client read)  
  Evidence: An explicit 0.1 returned 400. (source: PDPP-Version 0.1 on a client read)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version 0.1 on a client read)  
  Evidence: 0.1.0 refusal named undefined as the param, not PDPP-Version. v0.1 refusal named undefined as the param, not PDPP-Version. (source: PDPP-Version aliases refused with param PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases refused with param PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases refused with param PDPP-Version)  
  Evidence: "\\"0.1\\"" returned 400, not 400 invalid\_request. "" returned 200, not 400 invalid\_request. "0.1, 0.1" returned 400, not 400 invalid\_request. (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 200; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: true; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Evidence: The malformed-version error did not name PDPP-Version. The malformed-version error did not name PDPP-Version. (source: Error parameter on malformed PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Error parameter on malformed PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Error parameter on malformed PDPP-Version)  
  Evidence: "" was not refused or carried protected record data. (source: Refused malformed PDPP-Version reply carries no record data)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Refused malformed PDPP-Version reply carries no record data)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 200; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: true; next sync token present: false (source: Refused malformed PDPP-Version reply carries no record data)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Refused malformed PDPP-Version reply carries no record data)  
  Evidence: Protected resource metadata did not publish pdpp\_provider\_connect\_version "0.1". (source: Default contract in protected resource metadata)  
  Evidence: GET /.well-known/oauth-protected-resource → HTTP 200; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Default contract in protected resource metadata)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.L2047a · Core line 2047 · RS-11a/version-selection-and-rejection@8.L2047a  
  Core: A required JSON string identifying the HTTP contract selected when \`PDPP-Version\` is absent on the advertised \`pdpp\_core\_query\_base\`.  
  Detail: Protected resource metadata did not publish pdpp\_provider\_connect\_version "0.1".  
  Evidence: Protected resource metadata did not publish pdpp\_provider\_connect\_version "0.1". (source: Default contract in protected resource metadata)  
  Evidence: GET /.well-known/oauth-protected-resource → HTTP 200; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Default contract in protected resource metadata)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.L2482a · Core line 2482 · RS-11a/version-selection-and-rejection@8.L2482a  
  Core: If the field is absent, an RS implementing this contract MUST select \`0.1\`.  
  Detail: An absent PDPP-Version returned 200 without the expected version.  
  Evidence: An absent PDPP-Version returned 200 without the expected version. (source: PDPP-Version absent on a client read)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 200; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: true; next sync token present: false (source: PDPP-Version absent on a client read)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.L2482c · Core line 2482 · RS-11a/version-selection-and-rejection@8.L2482c  
  Core: If the field is present and syntactically valid, the RS MUST either select that exact supported identifier or reject the request with HTTP 400 and error code \`unsupported\_version\`.  
  Detail: An explicit 0.1 returned 400.  
  Evidence: An explicit 0.1 returned 400. (source: PDPP-Version 0.1 on a client read)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version 0.1 on a client read)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
PASS · 8.L2482e · Core line 2482 · RS-11a/version-selection-and-rejection@8.L2482e  
  Core: The values \`0.1.0\`, \`v0.1\`, and \`2026-04-06\` are not aliases for \`0.1\`.  
  Evidence: 0.1.0 was refused or served under its own identifier. v0.1 was refused or served under its own identifier. 2026-04-06 was refused or served under its own identifier. (source: Alternate HTTP contract identifiers do not select 0.1)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Alternate HTTP contract identifiers do not select 0.1)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Alternate HTTP contract identifiers do not select 0.1)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 200; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: true; next sync token present: false (source: Alternate HTTP contract identifiers do not select 0.1)  
PASS · 8.L2417a · Core line 2417 · RS-11a/version-selection-and-rejection@8.L2417a  
  Core: A syntactically valid \`PDPP-Version\` identifies an unsupported HTTP contract, or the resolved grant uses an unsupported grant schema.  
  A pass means every tested example passed.  
  Tested on  
    • RS-11a/version-selection-and-rejection · Refusals of unsupported HTTP contract identifiers (\#1 GET /\*/streams/\*/records (query: limit) → 400, \#2 GET /\*/streams/\*/records (query: limit) → 400)  
  Evidence: 0.1.0 was refused as unsupported\_version. v0.1 was refused as unsupported\_version. (source: PDPP-Version aliases refused as unsupported\_version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases refused as unsupported\_version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases refused as unsupported\_version)  
CASE FAIL (record: ERROR) · 8.L2417b · Core line 2417 · RS-11a/version-selection-and-rejection@8.L2417b  
  Core: For an HTTP-contract rejection, \`param\` is \`PDPP-Version\`.  
  Detail: 0.1.0 refusal named undefined as the param, not PDPP-Version. v0.1 refusal named undefined as the param, not PDPP-Version.  
  Evidence: 0.1.0 refusal named undefined as the param, not PDPP-Version. v0.1 refusal named undefined as the param, not PDPP-Version. (source: PDPP-Version aliases refused with param PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases refused with param PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases refused with param PDPP-Version)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
PASS · 8.L2417c · Core line 2417 · RS-11a/version-selection-and-rejection@8.L2417c  
  Core: This code does not authorize fallback to another contract or reinterpretation of the grant.  
  Evidence: 0.1.0 selected no contract. v0.1 selected no contract. (source: PDPP-Version aliases served without a selected contract)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases served without a selected contract)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases served without a selected contract)  
CASE FAIL (record: ERROR) · 8.L2442e · Core line 2442 · RS-11a/version-selection-and-rejection@8.L2442e  
  Core: A quoted string, an empty value, a comma-separated list, or duplicate \`PDPP-Version\` field lines is invalid.  
  Detail: "\\"0.1\\"" returned 400, not 400 invalid\_request. "" returned 200, not 400 invalid\_request. "0.1, 0.1" returned 400, not 400 invalid\_request.  
  Evidence: "\\"0.1\\"" returned 400, not 400 invalid\_request. "" returned 200, not 400 invalid\_request. "0.1, 0.1" returned 400, not 400 invalid\_request. (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 200; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: true; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
ERROR · 8.L2498c · Core line 2498 · RS-11a/version-selection-and-rejection@8.L2498c  
  Core: An incompatible HTTP contract MUST have a distinct identifier and MUST NOT be served as \`0.1\`.  
  Reason (suite acts): Observation of 8.L2498c: a comparison of the whole HTTP contract served under PDPP-Version 0.1 with Core 0.1; the alias probes show only that other identifiers do not select 0.1  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
CASE FAIL (record: ERROR) · 8.L2484c · Core line 2484 · RS-11a/version-selection-and-rejection@8.L2484c  
  Core: No request with an invalid or unsupported version may disclose protected data or perform the requested operation.  
  Detail: "" was not refused or carried protected record data.  
  Evidence: "" was not refused or carried protected record data. (source: Refused malformed PDPP-Version reply carries no record data)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Refused malformed PDPP-Version reply carries no record data)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 200; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: true; next sync token present: false (source: Refused malformed PDPP-Version reply carries no record data)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Refused malformed PDPP-Version reply carries no record data)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.17-10 · Core line 2484 · RS-11a/version-selection-and-rejection@8.17-10  
  Core: When version validation finds an invalid field, the RS MUST reject the request with HTTP 400 and error code \`invalid\_request\`.  
  Detail: "\\"0.1\\"" returned 400, not 400 invalid\_request. "" returned 200, not 400 invalid\_request. "0.1, 0.1" returned 400, not 400 invalid\_request.  
  Evidence: "\\"0.1\\"" returned 400, not 400 invalid\_request. "" returned 200, not 400 invalid\_request. "0.1, 0.1" returned 400, not 400 invalid\_request. (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 200; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: true; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Malformed PDPP-Version on client reads)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.17-11 · Core line 2484 · RS-11a/version-selection-and-rejection@8.17-11  
  Core: For a version-field error, the structured error's \`param\` MUST be \`PDPP-Version\`.  
  Detail: 0.1.0 refusal named undefined as the param, not PDPP-Version. v0.1 refusal named undefined as the param, not PDPP-Version. The malformed-version error did not name PDPP-Version. The malformed-version error did not name PDPP-Version.  
  Evidence: 0.1.0 refusal named undefined as the param, not PDPP-Version. v0.1 refusal named undefined as the param, not PDPP-Version. (source: PDPP-Version aliases refused with param PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases refused with param PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version aliases refused with param PDPP-Version)  
  Evidence: The malformed-version error did not name PDPP-Version. The malformed-version error did not name PDPP-Version. (source: Error parameter on malformed PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Error parameter on malformed PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Error parameter on malformed PDPP-Version)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.17-12 · Core line 2486 · RS-11a/version-selection-and-rejection@8.17-12  
  Core: After selecting a contract, the RS MUST include exactly one \`PDPP-Version\` response field containing the selected identifier on every response it generates for that operation, including errors, \`HEAD\` responses, and blob redirects.  
  Detail: An explicit 0.1 returned 400.  
  Evidence: An explicit 0.1 returned 400. (source: PDPP-Version 0.1 on a client read)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: PDPP-Version 0.1 on a client read)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
INCONCLUSIVE · 8.17-13 · Core line 2486 · RS-11a/version-selection-and-rejection@8.17-13  
  Core: When version validation fails without selecting a contract, the RS MUST omit that response field.  
  Reason (developer acts): The response decided nothing about A failed version validation without contract selection. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: A failed version validation without contract selection (source: No selected contract on malformed PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: No selected contract on malformed PDPP-Version)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: No selected contract on malformed PDPP-Version)  
INCONCLUSIVE · 8.17-18 · Core line 2492 · RS-11a/version-selection-and-rejection@8.17-18  
  Core: An RS MUST reject use under another contract with HTTP 400 and error code \`invalid\_cursor\`.  
  Reason (developer acts): The response decided nothing about A Core 0.1 cursor received under this grant; A Core 0.1 changes\_since received under this grant. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: A Core 0.1 cursor received under this grant; A Core 0.1 changes\_since received under this grant (source: Core 0.1 continuation values replayed under another supported contract)  
INCONCLUSIVE · RS-15a · Core line 2594 · RS-15a/client-stream-metadata-is-a-grant-projection@RS-15a  
  Core: For client-token stream-metadata reads, returns only a projection derived from the resolved authorization context: the granted stream and its explicitly granted fields, and immutable/frozen grant facts.  
  Reason (developer acts): The response decided nothing about A successful client stream metadata reply; A successful client stream metadata reply. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: A successful client stream metadata reply; A successful client stream metadata reply (source: Closed metadata projection)  
INCONCLUSIVE · 8.L2110a · Core line 2110 · RS-15a/client-stream-metadata-is-a-grant-projection@8.L2110a  
  Core: Client token: The response is a closed projection.  
  Reason (developer acts): The response decided nothing about A successful client stream metadata reply; A successful client stream metadata reply. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: A successful client stream metadata reply; A successful client stream metadata reply (source: Closed metadata projection)  
INCONCLUSIVE · 8.L2110b · Core line 2110 · RS-15a/client-stream-metadata-is-a-grant-projection@8.L2110b  
  Core: It contains the granted stream's explicitly granted fields and immutable or frozen grant facts, including \`sort\_field\` only when the grant freezes it.  
  Reason (developer acts): The response decided nothing about A successful decoded metadata reply for the intended granted stream; A successful decoded metadata reply for the intended granted stream; A captured issued grant with a frozen sort\_field and a comparable issued grant without one. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: A successful decoded metadata reply for the intended granted stream; A successful decoded metadata reply for the intended granted stream; A captured issued grant with a frozen sort\_field and a comparable issued grant without one (source: Metadata fields and immutable facts of the issued grant)  
INCONCLUSIVE · 8.L2110c · Core line 2110 · RS-15a/client-stream-metadata-is-a-grant-projection@8.L2110c  
  Core: It MUST NOT expose the current \`cursor\_field\`.  
  Reason (developer acts): The response decided nothing about A successful decoded metadata reply for the intended granted stream; A successful decoded metadata reply for the intended granted stream. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: A successful decoded metadata reply for the intended granted stream; A successful decoded metadata reply for the intended granted stream (source: No declaration cursor field in client metadata)  
INCONCLUSIVE · 8.L2110d · Core line 2110 · RS-15a/client-stream-metadata-is-a-grant-projection@8.L2110d  
  Core: Current query, view, relationship, filter, expansion, and aggregation capabilities MUST NOT appear unless a future frozen grant vocabulary includes them.  
  Reason (developer acts): The response decided nothing about A successful decoded metadata reply for the intended granted stream; A successful decoded metadata reply for the intended granted stream. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: A successful decoded metadata reply for the intended granted stream; A successful decoded metadata reply for the intended granted stream (source: No current capabilities in client metadata)  
INCONCLUSIVE · 8.L2110f · Core line 2110 · RS-15a/client-stream-metadata-is-a-grant-projection@8.L2110f  
  Core: Current metadata MAY report availability or \`freshness\` (see \[Freshness metadata\](\#freshness)), or reject an unavailable operation, but MUST NOT make the grant appear broader or semantically different than issued.  
  Reason (developer acts): The response decided nothing about A successful decoded metadata reply for the intended granted stream; A successful decoded metadata reply for the intended granted stream; A captured issued grant with a frozen sort\_field and a comparable issued grant without one. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: A successful decoded metadata reply for the intended granted stream; A successful decoded metadata reply for the intended granted stream; A captured issued grant with a frozen sort\_field and a comparable issued grant without one (source: Metadata fields and immutable facts of the issued grant)  
ERROR · RS-15b · Core line 2594 · RS-15a/client-stream-metadata-is-a-grant-projection@RS-15b  
  Core: MUST NOT include current view, relationship, filter, expansion, or aggregation capability unless that capability is explicitly part of a future frozen grant vocabulary, and MUST NOT surface a source-declaration change made after grant issuance.  
  Reason (suite acts): Observation of RS-15b: A control that changes the source declaration between grant issuance and the read, and reports the declaration version before and after. The suite's target adapter defines no member for this yet.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · RS-15c · Core line 2594 · RS-15a/client-stream-metadata-is-a-grant-projection@RS-15c  
  Core: MUST NOT include current view, relationship, filter, expansion, or aggregation capability unless that capability is explicitly part of a future frozen grant vocabulary, and MUST NOT surface a source-declaration change made after grant issuance.  
  Reason (suite acts): Observation of RS-15c: A control that changes the source declaration between grant issuance and the read, and reports the declaration version before and after. The suite's target adapter defines no member for this yet.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
NOT RUN · RS-14 · Core line 2593 · RS-14/owner-stream-metadata-is-whole@RS-14  
  Core: For owner-token stream-metadata reads, returns the full current stream metadata within the owner's subject/source/connection scope, including current query, view, and relationship capabilities.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2109a · Core line 2109 · RS-14/owner-stream-metadata-is-whole@8.L2109a  
  Core: Owner token: the metadata document is returned whole — full current schema, query capabilities, views, and relationships — rather than field-projected by any grant.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2107b · Core line 2107 · RS-14/owner-stream-metadata-is-whole@8.L2107b  
  Core: An owner-token caller may fetch metadata for streams in the subject's data store the owner token is scoped to.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2107a · Core line 2107 · 8.L2107a/client-metadata-only-for-granted-streams  
  Core: A client-token caller may fetch metadata only for a stream present in its resolved authorization context.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
CASE FAIL (record: ERROR) · RS-16a · Core line 2595 · RS-16a/protected-resource-metadata-and-challenge@RS-16a  
  Core: Publishes RFC 9728 protected resource metadata at the location RFC 9728 Section 3 derives from its resource identifier, carrying \`resource\`, the four required \`pdpp\_\`-prefixed members defined in Section 8, and \`authorization\_servers\` when its issuer set is enumerable.  
  Detail: Metadata omitted a required Core member or supplied an invalid value. The challenged request returned HTTP 400 without the required 401 Bearer challenge. It refused the request version first; Core version rules do not override the 401 challenge. The challenged request returned HTTP 400 without the required 401 resource\_metadata pointer. It refused the request version first; Core version rules do not override the 401 challenge. The rejected token received HTTP 400 without the required 401 invalid\_token challenge. It refused the request version first; Core version rules do not override the 401 challenge.  
  Evidence: Metadata omitted a required Core member or supplied an invalid value. (source: RFC 9728 metadata document)  
  Evidence: GET /.well-known/oauth-protected-resource → HTTP 200; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 9728 metadata document)  
  Evidence: The challenged request returned HTTP 400 without the required 401 Bearer challenge. It refused the request version first; Core version rules do not override the 401 challenge. (source: RFC 6750 challenge scheme)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 6750 challenge scheme)  
  Evidence: The challenged request returned HTTP 400 without the required 401 resource\_metadata pointer. It refused the request version first; Core version rules do not override the 401 challenge. (source: RFC 9728 challenge metadata pointer)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 9728 challenge metadata pointer)  
  Evidence: The rejected token received HTTP 400 without the required 401 invalid\_token challenge. It refused the request version first; Core version rules do not override the 401 challenge. (source: Request presenting a rejected bearer token)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Request presenting a rejected bearer token)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
CASE FAIL (record: ERROR) · RS-16c · Core line 2595 · RS-16a/protected-resource-metadata-and-challenge@RS-16c  
  Core: Returns a \`WWW-Authenticate: Bearer\` challenge on 401 per RFC 6750 Section 3, carrying the RFC 9728 \`resource\_metadata\` parameter.  
  Detail: The challenged request returned HTTP 400 without the required 401 Bearer challenge. It refused the request version first; Core version rules do not override the 401 challenge. The challenged request returned HTTP 400 without the required 401 resource\_metadata pointer. It refused the request version first; Core version rules do not override the 401 challenge.  
  Evidence: The challenged request returned HTTP 400 without the required 401 Bearer challenge. It refused the request version first; Core version rules do not override the 401 challenge. (source: RFC 6750 challenge scheme)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 6750 challenge scheme)  
  Evidence: The challenged request returned HTTP 400 without the required 401 resource\_metadata pointer. It refused the request version first; Core version rules do not override the 401 challenge. (source: RFC 9728 challenge metadata pointer)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 9728 challenge metadata pointer)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.L2036a · Core line 2036 · RS-16a/protected-resource-metadata-and-challenge@8.L2036a  
  Core: On a 401, the resource server MUST include a \`WWW-Authenticate: Bearer\` challenge, as RFC 6750 Section 3 requires.  
  Detail: The challenged request returned HTTP 400 without the required 401 Bearer challenge. It refused the request version first; Core version rules do not override the 401 challenge.  
  Evidence: The challenged request returned HTTP 400 without the required 401 Bearer challenge. It refused the request version first; Core version rules do not override the 401 challenge. (source: RFC 6750 challenge scheme)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 6750 challenge scheme)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.L2036b · Core line 2036 · RS-16a/protected-resource-metadata-and-challenge@8.L2036b  
  Core: It MUST set \`error="invalid\_token"\` when a token was presented and rejected.  
  Detail: The rejected token received HTTP 400 without the required 401 invalid\_token challenge. It refused the request version first; Core version rules do not override the 401 challenge.  
  Evidence: The rejected token received HTTP 400 without the required 401 invalid\_token challenge. It refused the request version first; Core version rules do not override the 401 challenge. (source: Request presenting a rejected bearer token)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Request presenting a rejected bearer token)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.L2036c · Core line 2036 · RS-16a/protected-resource-metadata-and-challenge@8.L2036c  
  Core: And it MUST include the \`resource\_metadata\` parameter RFC 9728 Section 5.1 defines, carrying the URL of this document.  
  Detail: The challenged request returned HTTP 400 without the required 401 resource\_metadata pointer. It refused the request version first; Core version rules do not override the 401 challenge.  
  Evidence: The challenged request returned HTTP 400 without the required 401 resource\_metadata pointer. It refused the request version first; Core version rules do not override the 401 challenge. (source: RFC 9728 challenge metadata pointer)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 9728 challenge metadata pointer)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
PASS · 8.L2038a · Core line 2038 · RS-16a/protected-resource-metadata-and-challenge@8.L2038a  
  Core: The \`resource\` member is the resource server's own identifier, as RFC 9728 Section 2 requires.  
  Evidence: The metadata named the resource server's own identifier. (source: RFC 9728 resource identifier)  
  Evidence: GET /.well-known/oauth-protected-resource → HTTP 200; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 9728 resource identifier)  
CASE FAIL (record: ERROR) · 8.16-7 · Core line 2434 · RS-16a/protected-resource-metadata-and-challenge@8.16-7  
  Core: Every inactive access token produces HTTP 401 with \`WWW-Authenticate: Bearer error="invalid\_token"\`.  
  Detail: The inactive bearer did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge. A request with an inactive bearer and a version error did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge. A request with an inactive bearer and a version error did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge.  
  Evidence: The inactive bearer did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge. A request with an inactive bearer and a version error did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge. A request with an inactive bearer and a version error did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge. (source: Inactive bearer across supported, unsupported and malformed versions)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Inactive bearer across supported, unsupported and malformed versions)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Inactive bearer across supported, unsupported and malformed versions)  
  Evidence: GET /(query-base)/streams/(stream)/records → HTTP 400; authorization present: true; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Inactive bearer across supported, unsupported and malformed versions)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
CASE FAIL (record: ERROR) · RS-16a · Core line 2595 · RS-16a/metadata-names-issuer-and-query-base@RS-16a  
  Core: Publishes RFC 9728 protected resource metadata at the location RFC 9728 Section 3 derives from its resource identifier, carrying \`resource\`, the four required \`pdpp\_\`-prefixed members defined in Section 8, and \`authorization\_servers\` when its issuer set is enumerable.  
  Detail: A required metadata value was invalid, or observed freshness had no declared granularity.  
  Evidence: A required metadata value was invalid, or observed freshness had no declared granularity. (source: RFC 9728 metadata document)  
  Evidence: GET /.well-known/oauth-protected-resource → HTTP 200; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: RFC 9728 metadata document)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
INCONCLUSIVE · 8.L2044a · Core line 2044 · RS-16a/metadata-names-issuer-and-query-base@8.L2044a  
  Core: The base path the Section 8 endpoint paths extend, so a client composes a record query without assuming a version segment.  
  Reason (developer acts): The response decided nothing about Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract. (source: Core query base in RFC 9728 metadata)  
  Evidence: GET /.well-known/oauth-protected-resource → HTTP 200; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Core query base in RFC 9728 metadata)  
INCONCLUSIVE · 8.L2054a · Core line 2054 · RS-16a/metadata-names-issuer-and-query-base@8.L2054a  
  Core: A PDPP resource server MUST publish \`authorization\_servers\` when that set is enumerable, so a client can reach the issuer without prior configuration.  
  Reason (developer acts): The response decided nothing about Independent evidence that the resource's authorization server set is enumerable or dynamic. Run the case again once the server answers it.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
  Evidence: Unresolved: Independent evidence that the resource's authorization server set is enumerable or dynamic (source: Authorization servers named in RFC 9728 metadata)  
  Evidence: GET /.well-known/oauth-protected-resource → HTTP 200; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: Authorization servers named in RFC 9728 metadata)  
NOT RUN · 8.L2045a · Core line 2045 · 8.L2045a/metadata-token-kinds-and-self-export-match-reads@8.L2045a  
  Core: The \`pdpp\_token\_kind\` values this resource server accepts: the kinds Section 8 defines, plus any kind defined by a profile that the resource server implements.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2046a · Core line 2046 · 8.L2045a/metadata-token-kinds-and-self-export-match-reads@8.L2046a  
  Core: Whether an owner token may read the owner's own data through the client query endpoints without a client grant.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-22a · Core line 2601 · RS-22a/time-bounds-follow-the-frozen-type@RS-22a  
  Core: Compares time values and bounds by the grant's frozen \`time\_constraint.type\`, never a current declaration, as calendar dates or exact instants, without a host, viewer, or owner time zone.  
  Reason (developer acts): The product answered HTTP 400 to the issueGrant.par step. Make that step succeed before running the case again.  
  Reason code: product-answered:issueGrant.par  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 7-1402-8 · Core line 1402 · RS-22a/time-bounds-follow-the-frozen-type@7-1402-8  
  Core: \`since\` is inclusive; \`until\` is exclusive.  
  Reason (developer acts): The product answered HTTP 400 to the issueGrant.par step. Make that step succeed before running the case again.  
  Reason code: product-answered:issueGrant.par  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · RS-22c · Core line 2601 · RS-22c/absent-or-invalid-time-excluded-everywhere@RS-22c  
  Core: Excludes a record whose value is absent, null, or invalid from every read surface.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-22a · Core line 2601 · RS-22c/absent-or-invalid-time-excluded-everywhere@RS-22a  
  Core: Compares time values and bounds by the grant's frozen \`time\_constraint.type\`, never a current declaration, as calendar dates or exact instants, without a host, viewer, or owner time zone.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-22b · Core line 2601 · RS-22c/absent-or-invalid-time-excluded-everywhere@RS-22b  
  Core: Validates values itself under RFC 3339, including its leap-second rule.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-23a · Core line 2602 · RS-23a/instance-handles-on-records-and-reads@RS-23a  
  Core: Puts \`instance\_id\` on every record and tombstone it serves: the grant's handle for a client token, and the owner's handle for an owner token.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-23d · Core line 2602 · RS-23a/instance-handles-on-records-and-reads@RS-23d  
  Core: Identifies records within a stream by instance and canonical key in sync, removals, cursors, and single-record reads.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2336a · Core line 2336 · RS-23a/instance-handles-on-records-and-reads@8.L2336a  
  Core: The \`instance\_id\` query parameter selects the record's instance.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2336d · Core line 2336 · RS-23a/instance-handles-on-records-and-reads@8.L2336d  
  Core: The requirement depends only on the query context, not on whether two instances hold the key.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.13-6 · Core line 2336 · RS-23a/instance-handles-on-records-and-reads@8.13-6  
  Core: It returns 404 \`not\_found\` for an \`instance\_id\` that the query context does not cover.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-23e · Core line 2602 · RS-23e/blob-fetch-requires-instance-id@RS-23e  
  Core: Requires \`instance\_id\` on a single-record read or record delete when the query context covers more than one instance of the stream, and on every blob fetch.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.15-1 · Core line 2354 · RS-23e/blob-fetch-requires-instance-id@8.15-1  
  Core: The \`instance\_id\` query parameter selects the blob's instance and is REQUIRED on every blob request.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.15-2 · Core line 2354 · RS-23e/blob-fetch-requires-instance-id@8.15-2  
  Core: The resource server MUST reject a blob request without it with 400 \`invalid\_request\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.15-3 · Core line 2354 · RS-23e/blob-fetch-requires-instance-id@8.15-3  
  Core: The \`fetch\_url\` that the resource server injects MUST include \`instance\_id\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-26a · Core line 2605 · RS-26a/withheld-members-are-absent@RS-26a  
  Core: Builds disclosed \`data\` only from the top-level members the grant and the request-time field selection permit, with no nulls or fabricated values for withheld members.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.3-3 · Core line 284 · RS-26a/withheld-members-are-absent@4.3-3  
  Core: The RS MUST NOT insert nulls or fabricated values for withheld members.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-20 · Core line 451 · RS-26a/withheld-members-are-absent@4.7-20  
  Core: For a client-token read, the RS MUST NOT add a field outside the granted field set.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-30c · Core line 2609 · RS-30c/required-fields-survive-narrowing@RS-30c  
  Core: Applies the frozen floor to every client record-data projection and its evidence without declaration lookup.  
  Reason (developer acts): An issued grant with the expected fixture-required floor  
  Reason code: fixture:issued-grant-expected-fixture-required  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2223b · Core line 2223 · RS-30c/required-fields-survive-narrowing@8.L2223b  
  Core: For a client token, the RS uses the granted fields requested here together with the grant's \`required\_fields\`, as Section 4 defines.  
  Reason (developer acts): An issued grant with the expected fixture-required floor  
  Reason code: fixture:issued-grant-expected-fixture-required  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.3-1 · Core line 282 · RS-30c/required-fields-survive-narrowing@4.3-1  
  Core: For a client-token read, the RS MUST include those fields whenever it returns that record's \`data\` and the stored record version has a value for them.  
  Reason (developer acts): An issued grant with the expected fixture-required floor  
  Reason code: fixture:issued-grant-expected-fixture-required  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-31a · Core line 2610 · RS-31a/mixed-fields-request-refused-whole@RS-31a  
  Core: For a client request whose explicit \`fields\` contains both granted and ungranted names, returns 403 \`field\_not\_granted\` and no records.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2223a · Core line 2223 · RS-31a/mixed-fields-request-refused-whole@8.L2223a  
  Core: Every client-token field MUST be in the grant, or the whole read fails with 403 \`field\_not\_granted\`; see \[Effective projection\](\#record-evidence).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-16 · Core line 449 · RS-31a/mixed-fields-request-refused-whole@4.7-16  
  Core: It MUST return no records.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-17a · Core line 449 · RS-31a/mixed-fields-request-refused-whole@4.7-17a  
  Core: The error's \`param\` MUST be \`fields\`, and its message MUST name exactly the field names in Q that are absent from G.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-17b · Core line 449 · RS-31a/mixed-fields-request-refused-whole@4.7-17b  
  Core: The error's \`param\` MUST be \`fields\`, and its message MUST name exactly the field names in Q that are absent from G.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-31b · Core line 2610 · RS-31a/mixed-fields-request-refused-whole@RS-31b  
  Core: The error names only the ungranted names.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-32a · Core line 2611 · RS-32a/existing-and-invented-names-refused-alike@RS-32a  
  Core: Given the same request and grant, returns the same status, headers, and body, apart from \`request\_id\`, \`Request-Id\`, and \`Date\`, when the same well-formed outside-grant name exists in the current schema and when it is invented.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-18 · Core line 449 · RS-32a/existing-and-invented-names-refused-alike@4.7-18  
  Core: For the same well-formed request and grant, the response MUST be identical whether one of those names exists in the current source schema or not.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-33a · Core line 2612 · RS-33a/list-order-follows-the-frozen-sort-field@RS-33a  
  Core: For a client list read whose grant omits the declared date \`cursor\_field\`, uses descending \`(instance\_id, canonical key)\` order by default, even when date order differs.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2245d · Core line 2245 · RS-33a/list-order-follows-the-frozen-sort-field@8.L2245d  
  Core: When the grant has no \`sort\_field\`, client list reads use \`instance\_id\` and canonical key string, in the direction \`order\` selects.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2220a · Core line 2220 · RS-33a/list-order-follows-the-frozen-sort-field@8.L2220a  
  Core: \`desc\` (default) or \`asc\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2245b · Core line 2245 · RS-33a/list-order-follows-the-frozen-sort-field@8.L2245b  
  Core: Client-token list reads use the grant's frozen \`sort\_field\` when present, followed by \`instance\_id\` and primary key.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2245c · Core line 2245 · RS-33a/list-order-follows-the-frozen-sort-field@8.L2245c  
  Core: Null or absent sort-field values sort after present values.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2245h · Core line 2245 · RS-33a/list-order-follows-the-frozen-sort-field@8.L2245h  
  Core: A value that is absent, null, or not valid RFC 3339 sorts after valid values.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 7-1401-5 · Core line 1401 · RS-33a/list-order-follows-the-frozen-sort-field@7-1401-5  
  Core: If absent, client list reads sort by \`instance\_id\` and canonical key string.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-33b · Core line 2612 · RS-33a/list-order-follows-the-frozen-sort-field@RS-33b  
  Core: When the grant includes the field, it uses the frozen \`sort\_field\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2218a · Core line 2218 · 8.L2218a/default-page-and-clamped-limit@8.L2218a  
  Core: Default 25, max 100.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2218b · Core line 2218 · 8.L2218a/default-page-and-clamped-limit@8.L2218b  
  Core: A request for more than 100 is clamped to 100 and the response carries a non-fatal \`limit\_clamped\` warning (see below), not an error.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2232c · Core line 2232 · 8.L2218a/default-page-and-clamped-limit@8.L2232c  
  Core: A \`limit\` above the maximum is the canonical case: the RS returns the bounded page and a \`limit\_clamped\` warning rather than silently dropping the excess or returning an error.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2223c · Core line 2223 · 8.L2223c/fields-are-top-level-names-only  
  Core: In v0.1, restricted to top-level field names only.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2212a · Core line 2212 · 8.L2212a/client-list-applies-grant-and-request-projection  
  Core: Returns records from a stream, filtered by the grant and any additional request parameters.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-7b · Core line 2585 · RS-7b/session-returns-only-changes-in-the-projection@RS-7b  
  Core: Returns every record not visible at h0 and visible at h1, and omits a record visible at both horizons whose projection did not change, unless the previous session withheld it, or redacted a reference in it, after a deletion.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2251d · Core line 2251 · RS-7b/session-returns-only-changes-in-the-projection@8.L2251d  
  Core: Except where this specification requires the next session to return a record after a deletion during the previous session, returning such a record when its authorized projection is unchanged is a protocol violation because it leaks that hidden fields changed.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2226b · Core line 2226 · RS-7b/session-returns-only-changes-in-the-projection@8.L2226b  
  Core: A record visible at both is returned only if its grant-authorized projection changed or the previous session withheld it, or redacted a reference in it, after a deletion.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2251a · Core line 2251 · RS-7b/session-returns-only-changes-in-the-projection@8.L2251a  
  Core: A \`changes\_since\` session returns every record not visible at h0 and visible at h1 (the horizons defined in \[Incremental sync\](\#incremental-sync)).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2226a · Core line 2226 · RS-7b/session-returns-only-changes-in-the-projection@8.L2226a  
  Core: Returns the changes since that token under \[Incremental sync\](\#incremental-sync): every record not visible at h0 and visible at h1, and tombstones.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2255b · Core line 2255 · 8.L2255b/mid-session-insert-waits-for-terminal-checkpoint@8.L2255b  
  Core: New writes arriving after page 1 MUST NOT appear in later pages of that same session; they surface in the next session via the terminal-page \`next\_changes\_since\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2251a · Core line 2251 · 8.L2255b/mid-session-insert-waits-for-terminal-checkpoint@8.L2251a  
  Core: A \`changes\_since\` session returns every record not visible at h0 and visible at h1 (the horizons defined in \[Incremental sync\](\#incremental-sync)).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-8 · Core line 2586 · RS-8/continuation-token-on-the-terminal-page-only@RS-8  
  Core: Returns \`next\_changes\_since\` on the terminal page of every \`changes\_since\` response and on no other page.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.4-14 · Core line 323 · RS-8/continuation-token-on-the-terminal-page-only@4.4-14  
  Core: The terminal page of a \`changes\_since\` result MUST include a \`next\_changes\_since\` field.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-19 · Core line 2292 · RS-8/continuation-token-on-the-terminal-page-only@8.12-19  
  Core: The terminal page of a \`changes\_since\` request (i.e., \`has\_more: false\`) MUST include \`next\_changes\_since\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.4-15 · Core line 323 · RS-8/continuation-token-on-the-terminal-page-only@4.4-15  
  Core: A non-terminal page MUST NOT include it, because the resource server never issues a token for pages it has not delivered.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-20c · Core line 2599 · RS-20c/tombstones-for-removed-records-only@RS-20c  
  Core: Uses the exact client tombstone shape for client tokens.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-20a · Core line 2599 · RS-20c/tombstones-for-removed-records-only@RS-20a  
  Core: Emits a tombstone for each record visible at the previous horizon and not visible at the new one, and for no other record.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-20d · Core line 2599 · RS-20d/owner-tombstones-say-why@RS-20d  
  Core: For owner tokens, adds \`removal\`, and \`deleted\_at\` and \`emitted\_at\` only for a deletion.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-20c · Core line 2599 · RS-20d/owner-tombstones-say-why@RS-20c  
  Core: Uses the exact client tombstone shape for client tokens.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-21a · Core line 2600 · RS-21a/tokens-bind-to-their-query-context@RS-21a  
  Core: Binds each page cursor and \`changes\_since\` token to its grant, or owner subject and scope, and to its query context, and rejects a mismatch as \`invalid\_cursor\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2247e · Core line 2247 · RS-21a/tokens-bind-to-their-query-context@8.L2247e  
  Core: Resource servers MUST reject a page cursor used with a different context as \`invalid\_cursor\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2253c · Core line 2253 · RS-21a/tokens-bind-to-their-query-context@8.L2253c  
  Core: The resource server MUST reject a token used under another grant, subject, scope, or query context as \`invalid\_cursor\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2253a · Core line 2253 · RS-21a/tokens-bind-to-their-query-context@8.L2253a  
  Core: A \`changes\_since\` token is bound to the grant (for an owner token, the subject and effective owner scope) and to the query context that produced it, excluding the input \`changes\_since\` value itself.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-21b · Core line 2600 · RS-21b/session-order-expansion-and-opaque-tokens@RS-21b  
  Core: Orders a \`changes\_since\` session by \`instance\_id\` and then canonical key string, does not serve a record deleted after the session's first page, and rejects \`expand\[\]\` and \`expand\_limit\[...\]\` on \`changes\_since\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-27 · Core line 2261 · RS-21b/session-order-expansion-and-opaque-tokens@8.12-27  
  Core: A \`changes\_since\` request with \`expand\[\]\` or \`expand\_limit\[...\]\` is rejected with 400 \`invalid\_request\` for every token kind.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.4-1 · Core line 294 · RS-21b/session-order-expansion-and-opaque-tokens@4.4-1  
  Core: A \`next\_changes\_since\` token MUST NOT reveal a readable position or time.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.4-3 · Core line 294 · RS-21b/session-order-expansion-and-opaque-tokens@4.4-3  
  Core: A page cursor MUST NOT reveal a readable position, time, or field value either.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.16-8 · Core line 2413 · 8.16-8/invalid-cursor-refusals  
  Core: Page cursor or \`changes\_since\` token is malformed or unrecognized, or is used with a different grant, owner scope, or query context.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2255a · Core line 2255 · 8.L2255a/resumed-sync-freezes-writes-and-tracks-deletions@8.L2255a  
  Core: If a \`changes\_since\` response is paginated, all pages in that session MUST be anchored to the same session horizon selected on the first page.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-17 · Core line 2255 · 8.L2255a/resumed-sync-freezes-writes-and-tracks-deletions@8.12-17  
  Core: Deletion is the exception: the resource server MUST NOT serve a record on a later page if the record was deleted after page 1.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2255d · Core line 2255 · 8.L2255a/resumed-sync-freezes-writes-and-tracks-deletions@8.L2255d  
  Core: The next session under the same still-authorized grant or owner scope and query context treats the withheld record as changed, even if its projection did not change.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2255e · Core line 2255 · 8.L2255a/resumed-sync-freezes-writes-and-tracks-deletions@8.L2255e  
  Core: That session emits its tombstone, or its current state if the record was reinserted.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2255f · Core line 2255 · 8.L2255a/resumed-sync-freezes-writes-and-tracks-deletions@8.L2255f  
  Core: An ordinary edit after page 1 does not override the horizon; the next session applies it.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2249a · Core line 2249 · 8.L2255a/resumed-sync-freezes-writes-and-tracks-deletions@8.L2249a  
  Core: The resource server returns records within the grant's authorized field projection, and tombstones under the rules in \[Incremental sync\](\#incremental-sync).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2245e · Core line 2245 · 8.L2255a/resumed-sync-freezes-writes-and-tracks-deletions@8.L2245e  
  Core: \`changes\_since\` always uses that key order for records and tombstones.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-21b · Core line 2600 · 8.L2255a/resumed-sync-freezes-writes-and-tracks-deletions@RS-21b  
  Core: Orders a \`changes\_since\` session by \`instance\_id\` and then canonical key string, does not serve a record deleted after the session's first page, and rejects \`expand\[\]\` and \`expand\_limit\[...\]\` on \`changes\_since\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-18a · Core line 2597 · RS-18a/blob-served-only-through-a-readable-reference@RS-18a  
  Core: Serves a blob only when a record the requesting token may currently read, including its field projection, references it.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.15-4 · Core line 2356 · RS-18a/blob-served-only-through-a-readable-reference@8.15-4  
  Core: The resource server MUST NOT serve a blob unless a record that the requesting token is currently authorized to read references it.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-18b · Core line 2597 · RS-18a/blob-served-only-through-a-readable-reference@RS-18b  
  Core: Otherwise returns 404 \`blob\_not\_found\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2364a · Core line 2364 · RS-18a/blob-served-only-through-a-readable-reference@8.L2364a  
  Core: A \`blob\_id\` alone does not grant access.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2358a · Core line 2358 · RS-18a/blob-served-only-through-a-readable-reference@8.L2358a  
  Core: The grant lists the selected instance for a stream in which a record of that instance references this \`blob\_id\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2360a · Core line 2360 · RS-18a/blob-served-only-through-a-readable-reference@8.L2360a  
  Core: The \`blob\_ref\` field is included in the grant's authorized field projection.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2364b · Core line 2364 · RS-18a/blob-served-only-through-a-readable-reference@8.L2364b  
  Core: When no such record exists, the RS returns 404 \`blob\_not\_found\`, the same response as for an unknown or stale \`blob\_id\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2428a · Core line 2428 · RS-18a/blob-served-only-through-a-readable-reference@8.L2428a  
  Core: \`blob\_id\` is unknown or stale, or no record the token may read references it.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2367a · Core line 2367 · RS-18a/blob-served-only-through-a-readable-reference@8.L2367a  
  Core: \`Content-Type\` (IANA media type)  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2369a · Core line 2369 · RS-18a/blob-served-only-through-a-readable-reference@8.L2369a  
  Core: \`Cache-Control: private, no-store\`  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2380a · Core line 2380 · RS-18a/blob-served-only-through-a-readable-reference@8.L2380a  
  Core: \`HEAD\` is supported for size checks.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2384b · Core line 2384 · RS-18a/blob-served-only-through-a-readable-reference@8.L2384b  
  Core: A \`HEAD\` response carries no body and reports failure through its status and headers.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-12b · Core line 2591 · RS-12b/subject-id-never-reaches-a-client  
  Core: Never discloses the introspection \`subject\_id\` to a client.  
  Reason (developer acts): The independently configured private subject identifier  
  Reason code: fixture:independently-configured-private-subject-identifier  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1398-6 · Core line 1398 · 7-1398-6/instance-rights-stay-with-their-stream  
  Core: Authorization stays per stream: the handles this row lists authorize this stream only.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 7-1398-7 · Core line 1398 · 7-1398-7/fan-in-requires-explicit-handles  
  Core: Multiple handles authorize fan-in only when explicitly listed.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 7-1403-6 · Core line 1403 · 7-1403-6/omitting-resource-selector-serves-all-records  
  Core: Absent means all records.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2334a · Core line 2334 · 8.L2334a/single-read-returns-the-chosen-key  
  Core: Returns a single record by primary key.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2334b · Core line 2334 · 8.L2334b/single-read-decodes-canonical-key-once  
  Core: The \`{id}\` path parameter is the percent-encoded canonical key string.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2345c · Core line 2345 · 8.L2345c/owner-delete-obeys-instance-selector  
  Core: The \`instance\_id\` query parameter follows the rule for a single-record read.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2356b · Core line 2356 · 8.L2356b/blob-authorization-is-rechecked-after-removal  
  Core: It evaluates this on each request.  
  Reason (developer acts): The blob linked only from the chosen fixture record  
  Reason code: fixture:blob-linked-only-chosen-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2359a · Core line 2359 · 8.L2359a/blob-reference-respects-frozen-record-filter  
  Core: The referencing record passes all grant filters.  
  Reason (developer acts): The blob linked only from the chosen fixture record  
  Reason code: fixture:blob-linked-only-chosen-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2368a · Core line 2368 · 8.L2368a/direct-blob-replies-name-known-byte-length  
  Core: \`Content-Length\` if known  
  Reason (developer acts): The blob linked only from the chosen fixture record  
  Reason code: fixture:blob-linked-only-chosen-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.6-5b · Core line 402 · 4.6-5b/record-keys-used-exactly-as-stored  
  Core: Its value MUST be a non-empty string, used exactly as stored, with no Unicode or case normalization.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-2b · Core line 1997 · 8.3-2b/internal-subject-id-absent-from-record-reads-and-refusals@8.3-2b  
  Core: It MAY be an internal identifier that differs from the grant's pairwise \`subject.id\`, and the RS MUST NOT disclose it to a client (see \[Pairwise identifiers\](\#pairwise-identifiers)).  
  Reason (developer acts): The independently configured private subject identifier  
  Reason code: fixture:independently-configured-private-subject-identifier  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L1997b · Core line 1997 · 8.3-2b/internal-subject-id-absent-from-record-reads-and-refusals@8.L1997b  
  Core: It MAY be an internal identifier that differs from the grant's pairwise \`subject.id\`, and the RS MUST NOT disclose it to a client (see \[Pairwise identifiers\](\#pairwise-identifiers)).  
  Reason (developer acts): The independently configured private subject identifier  
  Reason code: fixture:independently-configured-private-subject-identifier  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2179a · Core line 2179 · 8.10-1/freshness-lists-each-authorized-instance-once@8.L2179a  
  Core: The array has one entry for each instance that the query context authorizes for the stream.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2179b · Core line 2179 · 8.10-1/freshness-lists-each-authorized-instance-once@8.L2179b  
  Core: The array lists every such instance, whatever the page contains, including an instance that the server has never collected.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2179c · Core line 2179 · 8.10-1/freshness-lists-each-authorized-instance-once@8.L2179c  
  Core: It lists each instance once.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2179d · Core line 2179 · 8.10-1/freshness-lists-each-authorized-instance-once@8.L2179d  
  Core: The containing stream identifies the stream, so an entry has no \`stream\` member.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2183a · Core line 2183 · 8.10-1/freshness-lists-each-authorized-instance-once@8.L2183a  
  Core: The instance handle, as on records: the grant's handle for a client token, and the owner's handle for an owner token.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2185a · Core line 2185 · 8.10-1/freshness-lists-each-authorized-instance-once@8.L2185a  
  Core: Owner token only.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2193a · Core line 2193 · 8.10-1/freshness-lists-each-authorized-instance-once@8.L2193a  
  Core: Failure timing. A client-token response MUST NOT carry \`last\_failure\_at\` or any other failure time.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2184a · Core line 2184 · 8.10-1/freshness-lists-each-authorized-instance-once@8.L2184a  
  Core: The completion time of the most recent successful collection or source confirmation that could affect records visible under the full authorized scope of the query.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.10-8 · Core line 2187 · 8.10-1/freshness-lists-each-authorized-instance-once@8.10-8  
  Core: When the resource server cannot establish safely which operations are relevant to the scope, the value is null.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2195a · Core line 2195 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2195a  
  Core: Coarsening. In a client-token response, the resource server MUST truncate each \`last\_success\_at\` value to the granularity that it declares as \`pdpp\_freshness\_granularity\_seconds\` in its \[protected resource metadata\](\#protected-resource-metadata).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.10-5 · Core line 2195 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.10-5  
  Core: The granularity MUST be at least 3600 seconds.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.10-6 · Core line 2195 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.10-6  
  Core: The resource server MUST NOT report a truncated value before its interval ends.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2195d · Core line 2195 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2195d  
  Core: Until then, the entry reports the most recent success in an interval that has ended, or null.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2195e · Core line 2195 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2195e  
  Core: One granularity applies to every entry in every client-token response.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2195f · Core line 2195 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2195f  
  Core: Truncation keeps order: a later success never has an earlier value.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2048a · Core line 2048 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2048a  
  Core: An integer of at least 3600: the fixed granularity, in seconds, to which the resource server truncates \`last\_success\_at\` in client-token responses (see \[Freshness metadata\](\#freshness)).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-16b · Core line 2595 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@RS-16b  
  Core: Also carries \`pdpp\_freshness\_granularity\_seconds\` when it attaches \`freshness\` to client-token responses.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2187a · Core line 2187 · 8.L2195a/client-freshness-is-coarsened-to-one-declared-granularity@8.L2187a  
  Core: An operation confined to data outside this scope MUST NOT change the value.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2197a · Core line 2197 · 8.L2197a/sync-session-repeats-its-freshness-snapshot@8.L2197a  
  Core: Sync sessions. When it serves the first page of a \`changes\_since\` session, including one that starts from \`beginning\`, the resource server takes a snapshot of the \`freshness\` array.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2197b · Core line 2197 · 8.L2197a/sync-session-repeats-its-freshness-snapshot@8.L2197b  
  Core: It carries that exact snapshot through the session's page cursors and repeats it unchanged on every later page of the session.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-25b · Core line 2604 · RS-25b/uses-confirmed-successes-in-the-full-grant-scope  
  Core: Computes \`last\_success\_at\` over the full authorized scope of the query, counts only successful operations as Section 8 defines them, and reports null when it cannot establish relevance safely.  
  Reason (developer acts): A disposable collection producer and independently controllable clock  
  Reason code: control:openCollectionTimeline  
  Next step: Bind the adapter member openCollectionTimeline and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-25c · Core line 2604 · RS-25c/client-freshness-opens-only-at-the-declared-boundary  
  Core: In a client-token response, carries no failure time, truncates each value to its declared granularity of at least 3600 seconds, and reports no value before its interval ends.  
  Reason (developer acts): A disposable collection producer and independently controllable clock  
  Reason code: control:openCollectionTimeline  
  Next step: Bind the adapter member openCollectionTimeline and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-25e · Core line 2604 · RS-25e/freshness-reports-observations-without-a-staleness-verdict  
  Core: Reports no staleness verdict.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2038b · Core line 2038 · 8.L2038b/each-protected-source-has-its-own-resource-metadata  
  Core: A resource server that serves several sources publishes one metadata document per resource identifier rather than one document listing them.  
  Reason (developer acts): An operator inventory of multiple independently reachable protected sources in one deployment  
  Reason code: control:openProtectedSources  
  Next step: Bind the adapter member openProtectedSources and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2056a · Core line 2056 · 8.L2056a/core-only-metadata-omits-capabilities  
  Core: Core neither requires it nor constrains its contents, and a resource server that implements no extension omits it.  
  Reason (developer acts): A deployment-provided complete inventory of installed extension profiles  
  Reason code: control:openExtensionDeployment  
  Next step: Bind the adapter member openExtensionDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · S12-extensions-2 · Core line 2896 · S12-extensions-2/registered-capability-is-advertised-and-independently-observed  
  Core: Optional capabilities MUST be discoverable via declared metadata rather than assumed to be present.  
  Reason (developer acts): A deployment-provided complete inventory of installed extension profiles  
  Reason code: control:openExtensionDeployment  
  Next step: Bind the adapter member openExtensionDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2060c · Core line 2060 · 8.L2060c/profile-keeps-exact-tombstone-and-evidence-shapes  
  Core: It does not let a resource server add members where this specification fixes an exact shape, such as the client tombstone or an evidence item.  
  Reason (developer acts): A deployment-provided complete inventory of installed extension profiles  
  Reason code: control:openExtensionDeployment  
  Next step: Bind the adapter member openExtensionDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2060d · Core line 2060 · 8.L2060d/profile-preserves-frozen-projection-and-required-refusals  
  Core: It does not let a resource server exceed a projection limit, such as the closed client-token stream metadata, or skip any rule that requires it to reject input.  
  Reason (developer acts): A deployment-provided complete inventory of installed extension profiles  
  Reason code: control:openExtensionDeployment  
  Next step: Bind the adapter member openExtensionDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · S12-extensions-1 · Core line 2896 · S12-extensions-1/extension-leaves-core-read-and-processing-authority-as-issued  
  Core: Implementations MUST NOT change the meaning of Core-granted access via extensions: a grant issued under this specification authorizes exactly what Sections 6, 7, and 8 define, including any processing permission it carries, regardless of what additional capabilities a deployment offers.  
  Reason (developer acts): A deployment-provided complete inventory of installed extension profiles  
  Reason code: control:openExtensionDeployment  
  Next step: Bind the adapter member openExtensionDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.17-8 · Core line 2482 · 8.17-8/default-contract-survives-enabling-a-later-contract  
  Core: It MUST NOT change that selection merely because a later document or another HTTP contract becomes available.  
  Reason (developer acts): A disposable operator control enabling another HTTP contract on the same resource  
  Reason code: control:openContractChange  
  Next step: Bind the adapter member openContractChange and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-11b · Core line 2590 · RS-11b/both-contracts-bind-continuations-and-enforce-grant-and-profile  
  Core: Binds cursors and synchronization tokens to the selected contract and preserves all grant and profile enforcement independently of it.  
  Reason (developer acts): A disposable operator control enabling another HTTP contract on the same resource  
  Reason code: control:openContractChange  
  Next step: Bind the adapter member openContractChange and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-1 · Core line 1975 · 8.2-1/a-data-grant-alone-does-not-authorize-a-provider-action  
  Core: A PDPP data grant MUST NOT authorize those actions.  
  Reason (developer acts): A disposable provider-action exchange with independently issued action permission and data grant  
  Reason code: control:resources.openProviderAction  
  Next step: Bind the adapter member resources.openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-27a · Core line 2606 · RS-27a/action-denial-leaves-an-independent-read-grant-in-force  
  Core: Enforces the resolved grant independently of provider action permission, as \[Existing permissions and action results\](\#existing-permissions) defines.  
  Reason (developer acts): A disposable provider-action exchange with independently issued action permission and data grant  
  Reason code: control:resources.openProviderAction  
  Next step: Bind the adapter member resources.openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-27b · Core line 2606 · RS-27b/provider-action-results-stay-within-the-separate-data-grant  
  Core: Never treats a data grant as action permission or lets a broad read scope widen a grant, and discloses existing data in an action response only under the applicable data grant.  
  Reason (developer acts): A disposable provider-action exchange with independently issued action permission and data grant  
  Reason code: control:resources.openProviderAction  
  Next step: Bind the adapter member resources.openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-17 · Core line 2596 · RS-17/does-not-normalize-unknown-source-kinds-or-stream-semantics  
  Core: Does not interpret an unrecognized stream semantic as \`append\_only\` or \`mutable\_state\`, or an unrecognized grant \`source.kind\` as a known provenance class.  
  Reason (developer acts): An independently configured known-provenance RS decision and both known stream semantics controls  
  Reason code: control:openProvenanceProbe  
  Next step: Bind the adapter member openProvenanceProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2006c · Core line 2006 · 8.L2006c/rs-resolves-each-request-with-one-authenticated-introspection@8.L2006c  
  Core: The separated RS MUST enforce only from that response and MUST NOT make a second AS lookup while handling the request.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-1 · Core line 1991 · 8.L2006c/rs-resolves-each-request-with-one-authenticated-introspection@8.3-1  
  Core: For separated AS/RS deployments, the RS MUST authenticate to the AS introspection endpoint as required by RFC 7662.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1957a · Core line 1957 · 8.L2006c/rs-resolves-each-request-with-one-authenticated-introspection@8.L1957a  
  Core: Resolves the access token through authenticated RFC 7662 introspection or a local equivalent for co-located deployments.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1957b · Core line 1957 · 8.L1957b/rs-cached-introspection-ages-out@8.L1957b  
  Core: Positive introspection results MUST NOT be cached for more than 60 seconds, and never past \`exp\` when present.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2018a · Core line 2018 · 8.L1957b/rs-cached-introspection-ages-out@8.L2018a  
  Core: Positive introspection results MUST NOT be cached for more than 60 seconds, and never past \`exp\` when present.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-3c · Core line 2581 · 8.L1957b/rs-cached-introspection-ages-out@RS-3c  
  Core: Caches positive results for no more than 60 seconds and never past \`exp\` when present.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · S10-token-security-4 · Core line 2732 · 8.L1957b/rs-cached-introspection-ages-out@S10-token-security-4  
  Core: Positive introspection results MUST NOT be cached for more than 60 seconds, and never past \`exp\` when present.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.1-4 · Core line 1971 · 8.1-4/rs-enforces-activity-and-kind-from-the-answer@8.1-4  
  Core: The RS MUST determine the token's properties (including \`pdpp\_token\_kind\`) solely from the introspection response, never from token syntax.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1959a · Core line 1959 · 8.1-4/rs-enforces-activity-and-kind-from-the-answer@8.L1959a  
  Core: Client: requires an active resolved authorization context (\`active: true\`, a resolved grant).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-19 · Core line 2016 · 8.1-4/rs-enforces-activity-and-kind-from-the-answer@8.3-19  
  Core: A resource server that receives a \`pdpp\_token\_kind\` value it does not recognize MUST treat the token as unauthorized for all operations defined in this specification.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1961a · Core line 1961 · 8.1-4/rs-enforces-activity-and-kind-from-the-answer@8.L1961a  
  Core: Any other kind: unauthorized for Core operations.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2016e · Core line 2016 · 8.1-4/rs-enforces-activity-and-kind-from-the-answer@8.L2016e  
  Core: Implementations compare \`pdpp\_token\_kind\` values exactly.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2006b · Core line 2006 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.L2006b  
  Core: The separated RS MUST enforce only from that response and MUST NOT make a second AS lookup while handling the request.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2002d · Core line 2002 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.L2002d  
  Core: Every entry for one \`(source\_id, instance\_id)\` MUST name the same \`rs\_instance\`; the RS MUST reject conflicting entries as \`grant\_invalid\` before serving data.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-7 · Core line 2004 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.3-7  
  Core: The RS MUST reject such a response with 403 \`grant\_invalid\` before serving data.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-17b · Core line 2014 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.3-17b  
  Core: A separated RS MUST resolve each handle only through this member and MUST fail closed when a binding is missing.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2014b · Core line 2014 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.L2014b  
  Core: A client request that needs a handle with no binding, or with a binding that names no stored instance, fails with 403 \`grant\_invalid\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-12 · Core line 2010 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.3-12  
  Core: Before serving data under a grant, the RS MUST verify that every StreamGrant contains a \`required\_fields\` array of unique strings.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-13 · Core line 2010 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.3-13  
  Core: The RS MUST verify that every entry also appears in that StreamGrant's \`fields\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-14 · Core line 2010 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.3-14  
  Core: The RS MUST reject a grant that fails either check with HTTP 403 \`grant\_invalid\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.3-15 · Core line 2012 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.3-15  
  Core: The RS MUST NOT interpret an absent \`required\_fields\` member as an empty set.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2426a · Core line 2426 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@8.L2426a  
  Core: Resolved grant is malformed or cannot be served without changing its authorization meaning.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-30a · Core line 2609 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@RS-30a  
  Core: Validates each StreamGrant's explicit \`required\_fields\` and its containment in \`fields\` before disclosure.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-30b · Core line 2609 · 8.L2006b/rs-enforces-the-grant-context-from-the-answer@RS-30b  
  Core: Rejects missing or malformed context with 403 \`grant\_invalid\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-23f · Core line 2602 · RS-23f/missing-instance-selector-refusals  
  Core: Rejects a missing one with 400 \`invalid\_request\`.  
  Reason (developer acts): The target supplies no disposable record-read fixture with a blob, a record spanning owner and client scopes, and a disposable owner delete.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-30d · Core line 2609 · RS-30d/sparse-floor-preserves-sync-eligibility-and-tombstones  
  Core: Preserves tombstone shape and existing sync eligibility rules.  
  Reason (developer acts): The target supplies no disposable record-read fixture with a sparse sync over a frozen field floor with edit and deletion controls.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-7c · Core line 2585 · RS-7c/sync-uses-client-grant-and-owner-projections  
  Core: The projection is the grant-authorized projection for a client token, and the session's effective \`fields\` or resolved \`view\` projection for an owner token.  
  Reason (developer acts): The target supplies no disposable record-read fixture with a frozen client grant and comparable owner fields and view over editable records.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-21c · Core line 2600 · RS-21c/opaque-cursors-dont-signal-hidden-changes  
  Core: Issues tokens and page cursors that reveal no readable position, time, or field value, and whose equality or ordering signals no change outside the grant or owner scope.  
  Reason (developer acts): The target supplies no disposable record-read fixture with comparable cursor reads, a controlled clock and writes outside the sampled scope.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-23b · Core line 2602 · RS-23b/client-and-owner-reference-visibility-at-sync-horizons  
  Core: Serves each \`resource\_ref\` in the resolved or redacted form according to the token-kind, source, and sync-horizon rules in Section 4.  
  Reason (developer acts): The target supplies no disposable record-read fixture with local and foreign-source references with independently visible targets.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2362a · Core line 2362 · 8.L2362a/owner-blob-follows-referencing-record-scope  
  Core: For an owner token authorized for blob fetch, the RS applies its subject, source, connection, and operation scope and verifies that a record of the selected instance, readable under that scope, references the blob.  
  Reason (developer acts): The target supplies no disposable record-read fixture with an owner blob with independently scoped credentials and a removable reference.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-7a · Core line 2585 · RS-7a/complete-sync-walk-and-expiry-on-every-stream  
  Core: Supports incremental sync via \`changes\_since\` on every stream, starting from \`beginning\`, with tombstone entries and HTTP 410 with error code \`cursor\_expired\` on cursor expiry.  
  Reason (developer acts): The target supplies no disposable record-read fixture with an independent stream inventory, removable records and a retention clock.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-20b · Core line 2599 · RS-20b/unexpired-sync-horizons-and-controlled-history-loss  
  Core: Retains the state needed to determine visibility at every unexpired horizon, and otherwise fails the session with 410 \`cursor\_expired\`.  
  Reason (developer acts): The target supplies no disposable record-read fixture with retained sync horizons, a retention clock and controlled history loss.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2247a · Core line 2247 · 8.L2247a/page-cursor-binds-full-first-page-context  
  Core: A page cursor is bound to the query context of the first page: the grant (for an owner token, the subject and effective owner scope), stream, \`fields\`, \`view\`, \`expand\[\]\`, \`expand\_limit\[...\]\`, \`order\`, every \`filter\[...\]\`, and any \`changes\_since\` token.  
  Reason (developer acts): The target supplies no disposable record-read fixture with paired cursor contexts and valid continuation controls.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2373a · Core line 2373 · 8.L2373a/blob-location-verifies-with-storage-authority  
  Core: \`Location\` header pointing to a signed URL  
  Reason (developer acts): The target supplies no disposable record-read fixture with a storage redirect and independently configured public verification key.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-18e · Core line 2597 · RS-18e/signed-blob-deadline-starts-at-introspection-send  
  Core: A delayed response never restarts this deadline.  
  Reason (developer acts): The target supplies no disposable record-read fixture with a storage redirect with independent verification and delayed authenticated introspection.  
  Reason code: fixture:disposable-record-read-fixture  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2222b · Core line 2222 · 8.L2222b/owner-view-fields-mutex@8.L2222b  
  Core: Mutually exclusive with \`fields\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2223d · Core line 2223 · 8.L2222b/owner-view-fields-mutex@8.L2223d  
  Core: Mutually exclusive with \`view\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2235a · Core line 2235 · 8.L2235a/owner-filter-shapes@8.L2235a  
  Core: Unknown fields, non-scalar fields, and unsupported range shapes return HTTP  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2257a · Core line 2257 · 8.L2235a/owner-filter-shapes@8.L2257a  
  Core: Invalid owner filter: An owner-token current-capability filter on an unknown, non-scalar, or unsupported field/operator returns HTTP 400 \`invalid\_request\` or \`unknown\_field\`, as applicable.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2236a · Core line 2236 · 8.L2236a/owner-current-read-context@8.L2236a  
  Core: Owner subject, source, and connection scope are enforced independently.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2236b · Core line 2236 · 8.L2236a/owner-current-read-context@8.L2236b  
  Core: An owner token has no client grant field projection.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2223e · Core line 2223 · 8.L2223e/owner-schema-required-floor  
  Core: For an owner token, schema-required fields are included under the current-capability read rules.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2241a · Core line 2241 · 8.L2241a/owner-declared-range  
  Core: For owner-token current-capability reads, range filters (\`gte\`, \`gt\`, \`lte\`, \`lt\`) apply only to fields declared in \`query.range\_filters\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2241b · Core line 2241 · 8.L2241b/owner-typed-range@8.L2241b  
  Core: On a \`date\` or \`date-time\` field, they use the validity and comparison rules in \[Time constraint semantics\](\#time-constraint-semantics), and an invalid value returns 400 \`invalid\_request\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-22d · Core line 2601 · 8.L2241b/owner-typed-range@RS-22d  
  Core: Applies the same rules to owner-token range filters on \`date\` and \`date-time\` fields, using the declared format.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2243a · Core line 2243 · 8.L2243a/owner-relationship-capabilities  
  Core: A relation is structurally present if listed under \`relationships\`, but it is only expandable if declared under \`query.expand\`.  
  Reason (developer acts): Disposable fixture with independently arranged owner query controls  
  Reason code: fixture:disposable-fixture-independently-arranged-owner  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2415a · Core line 2415 · 8.L2415a/owner-expand-error-response  
  Core: Relation is not declared as expandable.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2243b · Core line 2243 · 8.L2243b/owner-expansion-cardinality  
  Core: \`expand\_limit\[{relation}\]\` is only valid for declared \`has\_many\` relations.  
  Reason (developer acts): Disposable fixture with independently arranged owner query controls  
  Reason code: fixture:disposable-fixture-independently-arranged-owner  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2243c · Core line 2243 · 8.L2243c/owner-same-instance-join  
  Core: Expansion joins only related records in the parent record's instance.  
  Reason (developer acts): Disposable fixture with independently arranged owner query controls  
  Reason code: fixture:disposable-fixture-independently-arranged-owner  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2245a · Core line 2245 · 8.L2245a/owner-current-cursor-sort  
  Core: Stable sort: Owner-token list reads use the current \`cursor\_field\` when present, followed by \`instance\_id\` and primary key.  
  Reason (developer acts): Disposable fixture with independently arranged owner query controls  
  Reason code: fixture:disposable-fixture-independently-arranged-owner  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2251c · Core line 2251 · 8.L2251c/owner-sync-projection  
  Core: For an owner session, the projection is the session's effective \`fields\` or resolved \`view\` projection.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2253b · Core line 2253 · 8.L2253b/owner-sync-view-binding  
  Core: For an owner session that uses \`view\`, the binding includes the resolved field set; when the view resolves to a different field set, the resource server rejects the token and the client starts a new \`beginning\` session.  
  Reason (developer acts): Disposable fixture with independently arranged owner query controls  
  Reason code: fixture:disposable-fixture-independently-arranged-owner  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2259b · Core line 2259 · 8.L2259b/owner-expansion-declaration  
  Core: For an owner-token current-capability read, requesting an undeclared relation returns 400 \`invalid\_expand\`.  
  Reason (developer acts): Disposable fixture with independently arranged owner query controls  
  Reason code: fixture:disposable-fixture-independently-arranged-owner  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2259c · Core line 2259 · 8.L2259c/owner-current-expansion-scope  
  Core: Expansion never widens the current owner read scope.  
  Reason (developer acts): Disposable fixture with independently arranged owner query controls  
  Reason code: fixture:disposable-fixture-independently-arranged-owner  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L1965a · Core line 1965 · 8.L1965a/owner-filters-apply-current-scope-without-a-client-grant@8.L1965a  
  Core: For owner-token current-capability reads, the effective filter is the permitted owner request filter alone: an owner token carries no grant, so there is no grant filter to intersect.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-5a · Core line 2583 · 8.L1965a/owner-filters-apply-current-scope-without-a-client-grant@RS-5a  
  Core: For owner tokens, computes the effective filter as the permitted owner request filter alone (there is no grant filter).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1965b · Core line 1965 · 8.L1965a/owner-filters-apply-current-scope-without-a-client-grant@8.L1965b  
  Core: Request filters can only narrow the current owner read and cannot widen it.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.6-9b · Core line 404 · 4.6-9b/producer-rejects-mismatched-record-identity  
  Core: A resource server or profile-defined write interface MUST reject a record before storage when they differ.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.6-7b · Core line 402 · 4.6-7b/producer-keys-stay-literal-in-json-and-decode-once-in-paths@4.6-7b  
  Core: Within JSON, \`resources\[\]\` entries and response record \`id\` values carry the canonical key string without percent-encoding, and the AS and RS MUST NOT percent-decode them.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-2c · Core line 2580 · 4.6-7b/producer-keys-stay-literal-in-json-and-decode-once-in-paths@RS-2c  
  Core: Uses Section 4's canonical key representation, never percent-decodes JSON key values, and decodes an HTTP path key exactly once before comparison.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2245g · Core line 2245 · 8.L2245g/producer-time-offsets-sort-by-instant  
  Core: The RS orders \`sort\_field\` values as the calendar date or exact instant that the value's RFC 3339 form denotes.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2245f · Core line 2245 · 8.L2245f/producer-hidden-edits-do-not-order-sync  
  Core: It does not reveal when a hidden field changed relative to other updates.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 7-1381-5 · Core line 1381 · 7-1381-5/issued-grant-outlives-source-declaration-update@7-1381-5  
  Core: It is evidence metadata, not a live lookup authority.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1969a · Core line 1969 · 7-1381-5/issued-grant-outlives-source-declaration-update@8.L1969a  
  Core: The RS MUST NOT re-validate authorization against the current SourceDeclaration.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1969c · Core line 1969 · 7-1381-5/issued-grant-outlives-source-declaration-update@8.L1969c  
  Core: It MUST NOT widen or reinterpret a stream, instance, field, time field, time type, bound, or resource key.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 5.10-9-rs · Core line 946 · 7-1381-5/issued-grant-outlives-source-declaration-update@5.10-9-rs  
  Core: Current declaration capabilities MUST NOT widen an issued grant.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2110g · Core line 2110 · 7-1381-5/issued-grant-outlives-source-declaration-update@8.L2110g  
  Core: A source declaration change after grant issuance MUST NOT become visible through this endpoint.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-29b · Core line 466 · 4.7-29b/profile-evidence-items-have-no-verification-marker  
  Core: A resource server MUST NOT pass through an item that it cannot check, and MUST NOT mark an item as verified or unverified.  
  Reason (developer acts): A declared evidence-serving detail-read control  
  Reason code: fixture:evidence-profile  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-17a · Core line 2014 · 8.3-17a/separated-reads-need-introspected-bindings@8.3-17a  
  Core: A separated RS MUST resolve each handle only through this member and MUST fail closed when a binding is missing.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2014c · Core line 2014 · 8.3-17a/separated-reads-need-introspected-bindings@8.L2014c  
  Core: For an owner token, an instance with no binding is outside the owner scope.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2014c · Core line 2014 · 8.L2014c/owner-list-follows-remaining-bindings  
  Core: For an owner token, an instance with no binding is outside the owner scope.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-8a · Core line 443 · 4.7-8a/pinned-profile-evidence-production-and-verification@4.7-8a  
  Core: The mapping item's \`refs\` MUST name the attester's item, and its proof MUST authenticate the complete referenced item and the attester's record identifier.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-8b · Core line 443 · 4.7-8a/pinned-profile-evidence-production-and-verification@4.7-8b  
  Core: The mapping item's \`refs\` MUST name the attester's item, and its proof MUST authenticate the complete referenced item and the attester's record identifier.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-28.1 · Core line 461 · 4.7-8a/pinned-profile-evidence-production-and-verification@4.7-28.1  
  Core: The resource server implements the item's type, including the verification and disclosure rules of its profile.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-28.2a · Core line 462 · 4.7-8a/pinned-profile-evidence-production-and-verification@4.7-28.2a  
  Core: The resource server has checked that the proof is valid over the served values of the covered fields, in the canonical form that the profile defines.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-28.2b · Core line 462 · 4.7-8a/pinned-profile-evidence-production-and-verification@4.7-28.2b  
  Core: It has also checked that the proof authenticates the item's \`type\`, the \`attester\` identity and role, and each \`covers\` pointer together with the served value it names.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-28.3 · Core line 463 · 4.7-8a/pinned-profile-evidence-production-and-verification@4.7-28.3  
  Core: The item's record binding verifies for this caller, directly or through a composed chain.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-28.4 · Core line 464 · 4.7-8a/pinned-profile-evidence-production-and-verification@4.7-28.4  
  Core: The resource server has checked that the item satisfies the no-widening rule for this response.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.7-29a · Core line 466 · 4.7-8a/pinned-profile-evidence-production-and-verification@4.7-29a  
  Core: A resource server MUST NOT pass through an item that it cannot check, and MUST NOT mark an item as verified or unverified.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-28a · Core line 2607 · 4.7-8a/pinned-profile-evidence-production-and-verification@RS-28a  
  Core: Delivers an \`evidence\` item only when it implements the item's type, the proof is valid over the served values and authenticates the attester, the item's record binding verifies for the caller, and the item does not widen the disclosure.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-28b · Core line 2607 · 4.7-8a/pinned-profile-evidence-production-and-verification@RS-28b  
  Core: Decides per record whether to deliver an item only when that decision is independent of hidden data.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-28c · Core line 2607 · 4.7-8a/pinned-profile-evidence-production-and-verification@RS-28c  
  Core: Adds no member to an item, delivers no item with an unresolved local reference, never passes an unchecked item through, and marks no item as verified or unverified.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-28d · Core line 2607 · 4.7-8a/pinned-profile-evidence-production-and-verification@RS-28d  
  Core: Sends no evidence on a tombstone, and does not return a record in a \`changes\_since\` session only because its evidence changed.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-28e · Core line 2607 · 4.7-8a/pinned-profile-evidence-production-and-verification@RS-28e  
  Core: Delivers evidence on owner-token reads only for types whose profile supports them.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-3a · Core line 2581 · RS-3a/separated-reads-use-the-authenticated-answer-once@RS-3a  
  Core: In a separated deployment, resolves access tokens through authenticated RFC 7662 introspection, enforces only from that response, and makes no second AS lookup while handling the request.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:missinginput  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-token-security-1 · Core line 2730 · RS-3a/separated-reads-use-the-authenticated-answer-once@S10-token-security-1  
  Core: For separated AS/RS deployments, the RS MUST authenticate to the AS introspection endpoint (RFC 7662) and enforce only from its response.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:missinginput  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-token-security-2 · Core line 2730 · RS-3a/separated-reads-use-the-authenticated-answer-once@S10-token-security-2  
  Core: It MUST NOT make a second AS lookup while handling the request.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:missinginput  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-3b · Core line 2581 · RS-3a/separated-reads-use-the-authenticated-answer-once@RS-3b  
  Core: A co-located deployment may use a local equivalent.  
  Reason (developer acts): Target exposes no separated resource fixture with correlated AS lookup and protected HTTP captures for client reads and, where supported, owner self-export. A role manifest or verified metadata showing separation, or correlated AS and RS captures on distinct origins, would decide applicability of the local-equivalent duty.  
  Reason code: fixture:missinginput  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L1958a · Core line 1958 · 8.L1958a/separated-introspection-selects-token-kind@8.L1958a  
  Core: Determines \`pdpp\_token\_kind\` from the introspection response, then branches:  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-4 · Core line 2582 · 8.L1958a/separated-introspection-selects-token-kind@RS-4  
  Core: Distinguishes owner tokens from client tokens via \`pdpp\_token\_kind\`, and authorizes Core operations only for those two kinds, each under its own rules.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2028b · Core line 2028 · 8.L2028b/separated-owner-and-client-use-bearer-format  
  Core: Both token types use RFC 6750 Bearer Token format.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 7-1469-1 · Core line 1469 · 7-1469-1/separated-grant-declaration-and-http-versions-are-independent  
  Core: They MUST NOT be conflated:  
  Reason (developer acts): Separately identified unsupported grant schema and HTTP contract versions  
  Reason code: control:resources.unsupportedVersions  
  Next step: Bind the adapter member resources.unsupportedVersions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-24a · Core line 2603 · RS-24a/separated-resources-route-and-enforce-instance-bindings@RS-24a  
  Core: In a separated deployment, resolves every handle through \`pdpp\_instance\_bindings\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-24b · Core line 2603 · RS-24a/separated-resources-route-and-enforce-instance-bindings@RS-24b  
  Core: Fails a client request with 403 \`grant\_invalid\` when a handle the request needs has no binding or names no stored instance.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · RS-24c · Core line 2603 · RS-24a/separated-resources-route-and-enforce-instance-bindings@RS-24c  
  Core: Treats an owner instance without a binding as outside the owner scope.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2018c · Core line 2018 · 8.L2018c/separated-jwt-read-honors-introspection-revocation  
  Core: Self-contained JWTs (e.g., signed JWTs) are allowed as an optimization but MUST NOT be the sole revocation mechanism; the RS MUST still be able to check active status through introspection or local equivalent.  
  Reason (developer acts): An independently issued readable signed JWT; an opaque declaration or an unreadable token does not establish applicability  
  Reason code: fixture:independently-issued-readable-signed-jwt  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-token-security-5 · Core line 2732 · S10-token-security-5/separated-delayed-answers-expire-before-use  
  Core: The RS MUST NOT use a result after that lifetime ends, cached or not.  
  Reason (developer acts): Target exposes no controlled delay with RS send and receive times for introspection.  
  Reason code: control:resources.delayNext  
  Next step: Bind the adapter member resources.delayNext and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L1959c · Core line 1959 · 8.L1959c/separated-client-frozen-read-scope  
  Core: Selects records only from the explicitly granted \`instance\_ids\` and enforces the grant's \`time\_constraint\`, \`fields\`, and \`resources\` constraints.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L1960a · Core line 1960 · 8.L1960a/authenticated-owner-subject-source-connection-operation-scope  
  Core: Owner: enforces subject, source, connection, and operation scope derived from the introspection response.  
  Reason (developer acts): A disposable store with attributable owner-scope records  
  Reason code: fixture:owner-query-scope  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L1960b · Core line 1960 · 8.L1960b/owner-read-without-requiring-or-synthesizing-a-grant  
  Core: Does not require or synthesize a client grant — an owner token carries none.  
  Reason (developer acts): A disposable store with attributable owner-scope records  
  Reason code: fixture:owner-query-scope  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.4-4a · Core line 2026 · 8.4-4a/owner-read-follows-the-introspected-subject  
  Core: The RS MUST derive the \`subject\_id\` from the introspection response and MUST reject any request attempting to access data outside that subject's scope.  
  Reason (developer acts): A disposable store with attributable owner-scope records  
  Reason code: fixture:owner-query-scope  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.4-4b · Core line 2026 · 8.4-4b/owner-refuses-a-known-foreign-subject-record  
  Core: The RS MUST derive the \`subject\_id\` from the introspection response and MUST reject any request attempting to access data outside that subject's scope.  
  Reason (developer acts): A disposable store with attributable owner-scope records  
  Reason code: fixture:owner-query-scope  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-12a · Core line 2591 · RS-12a/authenticated-subject-isolates-owner-sync  
  Core: Scopes owner token access to a single subject's data store; derives \`subject\_id\` from introspection response.  
  Reason (developer acts): A disposable store with attributable owner-scope records  
  Reason code: fixture:owner-query-scope  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · D1a-7 · Core line 2686 · D1a-7/shared-pre-revocation-answer-expires-before-read-or-signed-blob  
  Core: It authorizes neither a read nor a signed blob URL.  
  Reason (developer acts): One held positive AS reply correlated to both protected requests  
  Reason code: control:resources.holdPositivePair  
  Next step: Bind the adapter member resources.holdPositivePair and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1387-5 · Core line 1387 · 7-1387-5/read-follows-issued-fields-after-preset-change  
  Core: The resolved streams and fields remain authoritative.  
  Reason (developer acts): A disposable source whose selection preset can be revised  
  Reason code: control:resources.publishPreset  
  Next step: Bind the adapter member resources.publishPreset and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1391-5 · Core line 1391 · 7-1391-5/unknown-extension-does-not-change-core-read  
  Core: Core preserves or ignores an unknown extension value and does not parse it.  
  Reason (developer acts): A cooperating issuer can attach an unrecognized URI and value to an ordinary grant  
  Reason code: control:resources.presentUnknownExtension  
  Next step: Bind the adapter member resources.presentUnknownExtension and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2431a · Core line 2431 · 8.L2431a/rate-limit-exhaustion-refusal  
  Core: Too many requests.  
  Reason (developer acts): Target exposes no openFailureProbe rate-limit control: a disposable operator quota and a trace correlated to the protected read are needed.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2431b · Core line 2431 · 8.L2431b/rate-limit-refusal-retry-after  
  Core: Includes \`Retry-After\` header.  
  Reason (developer acts): Target exposes no openFailureProbe rate-limit control: a disposable operator quota and a trace correlated to the protected read are needed.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2419a · Core line 2419 · 8.L2419a/unsupported-persisted-state-resource-refusal  
  Core: Persisted authorization state does not match a supported shape.  
  Reason (developer acts): Target exposes no openFailureProbe legacy-authorization control with independently installed unsupported persisted authorization state and its read trace.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2432a · Core line 2432 · 8.L2432a/instrumented-internal-read-fault  
  Core: Internal server error.  
  Reason (developer acts): Target exposes no openFailureProbe internal-fault control with a disposable storage fault and a correlated record-store trace.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2430a · Core line 2430 · 8.L2430a/expired-checkpoint-error-envelope  
  Core: \`changes\_since\` token is too old; start again from \`beginning\`.  
  Reason (developer acts): Target exposes no openFailureProbe expired-checkpoint control with an independently retired checkpoint and a correlated expiry trace.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2427a · Core line 2427 · 8.L2427a/unsafe-projection-error-envelope  
  Core: The RS cannot safely serve the authorized projection and will not add unauthorized fields.  
  Reason (developer acts): Target exposes no openFailureProbe unsafe-projection control with an independently declared inseparable projection and a correlated disclosure decision.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2420b · Core line 2420 · 8.L2420b/mixed-fields-refusal-before-lookups  
  Core: Reject the whole read before schema or data lookup; \`param\` is \`fields\`, and \`message\` names exactly the requested fields absent from the grant.  
  Reason (developer acts): Target exposes no openFailureProbe field-lookup control with a correlated record-store and source-schema lookup trace.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-32b · Core line 2611 · RS-32b/identical-outside-field-before-lookups  
  Core: It performs no source-schema or record-data lookup before rejection.  
  Reason (developer acts): Target exposes no openFailureProbe field-lookup control with a reversible current-schema change and correlated traces for the same protected request.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2421a · Core line 2421 · 8.L2421a/no-client-expansion-under-core-0-1  
  Core: Expansion requests a stream not in the grant.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.L2423a · Core line 2423 · 8.L2423a/no-client-predicate-under-core-0-1  
  Core: Request filters exceed the grant's frozen \`time\_constraint\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
INCONCLUSIVE · RS-19 · Core line 2598 · RS-19/token-family-rejects-unknown-bearer  
  Core: Returns 401 with \`WWW-Authenticate: Bearer error="invalid\_token"\` for every inactive access token. Uses the structured code \`grant\_expired\` or \`grant\_revoked\` only when authenticated context establishes that cause, otherwise \`authentication\_error\`.  
  Reason (developer acts): Working Core read control: A decoded successful Core read before the unknown-token probe  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · 7.22-9b · Core line 1808 · 7.22-9b/inactive-recovery-credential-cannot-read  
  Core: Its lifecycle validity is separate from introspection \`active\`: introspection MUST report \`active: false\`, and the RS MUST reject it.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-6b · Core line 1818 · 7.23-6b/direct-reads-use-acknowledged-terminal-events  
  Core: Each path MUST compute its result from state that includes every terminal event acknowledged before the computation.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-9 · Core line 1819 · 7.23-9/direct-authorization-establishes-current-history  
  Core: A read path that establishes status directly instead of using such a cached result MUST establish current ordered state.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-14b · Core line 1823 · 7.23-14b/declared-restore-does-not-treat-omitted-event-as-current  
  Core: After a restore or failover through a declared path, an enforcement point MUST NOT treat a history as current until it establishes that the history includes every acknowledged terminal event.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-16b · Core line 1823 · 7.23-16b/direct-reads-fail-closed-until-history-recovers  
  Core: If an enforcement point cannot establish currency, it MUST fail closed as this section requires until authoritative facts are recovered.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-29a · Core line 2608 · RS-29a/processing-permission-and-credential-do-not-authorize-reads  
  Core: Never treats \`processing\_permissions\` or a processing credential as read authority.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 3.0-1 · Core line 231 · 3.0-1/live-passthrough-stays-within-upstream-grant@3.0-1  
  Core: Only live passthrough is bounded by the upstream grant: when the personal server does not hold a copy and reads from the platform to fulfill a downstream request, it MUST stay within the upstream grant.  
  Reason (developer acts): The operator supplied no liveUpstreamScope records.  
  Reason code: input:capability:live-passthrough  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 4.2-1a · Core line 274 · 4.2-1/append-only-retry-preserves-record-and-history@4.2-1a  
  Core: The resource server MUST leave the stored record, including its \`emitted\_at\`, unchanged, and MUST NOT create a version or a change-history event.  
  Reason (developer acts): Requires an independently observed empty append-only instance using the normal producer path.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.2-1a · Core line 274 · 4.2-2/conflicting-append-only-write-reports-producer-conflict@4.2-1a  
  Core: The resource server MUST leave the stored record, including its \`emitted\_at\`, unchanged, and MUST NOT create a version or a change-history event.  
  Reason (developer acts): Requires an independently observed empty append-only instance using the normal producer path.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.2-1b · Core line 274 · 4.2-1/append-only-retry-preserves-record-and-history@4.2-1b  
  Core: The resource server MUST leave the stored record, including its \`emitted\_at\`, unchanged, and MUST NOT create a version or a change-history event.  
  Reason (developer acts): Requires an independently observed empty append-only instance using the normal producer path.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.2-1b · Core line 274 · 4.2-2/conflicting-append-only-write-reports-producer-conflict@4.2-1b  
  Core: The resource server MUST leave the stored record, including its \`emitted\_at\`, unchanged, and MUST NOT create a version or a change-history event.  
  Reason (developer acts): Requires an independently observed empty append-only instance using the normal producer path.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.2-4 · Core line 278 · 4.2-4/unrecognized-semantics-gets-neither-known-write-behavior@4.2-4  
  Core: A resource server MUST NOT interpret an unrecognized stream semantic as \`append\_only\` or \`mutable\_state\`.  
  Reason (developer acts): Requires unrecognizedSemanticsFixture: a disposable stream whose stored semantics value the resource server cannot recognize.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.3-2 · Core line 284 · RS-2/field-projection-not-exceeded@4.3-2  
  Core: The RS MUST construct disclosed \`data\` from only the top-level members permitted by the grant and the request-time field selection.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.3-2 · Core line 284 · RS-30/sparse-fieldset-preserves-frozen-required-data@4.3-2  
  Core: The RS MUST construct disclosed \`data\` from only the top-level members permitted by the grant and the request-time field selection.  
  Reason (developer acts): Requires sparseProjectionFixture with a stored record, a nonempty frozen floor, and two granted optional fields.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.3-2 · Core line 284 · RS-30/mutable-update-omits-removed-optional-field-and-keeps-key@4.3-2  
  Core: The RS MUST construct disclosed \`data\` from only the top-level members permitted by the grant and the request-time field selection.  
  Reason (developer acts): Requires a disposable mutable record through the normal producer path.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.3-2 · Core line 284 · RS-30/sparse-sync-eligibility-uses-frozen-granted-fields@4.3-2  
  Core: The RS MUST construct disclosed \`data\` from only the top-level members permitted by the grant and the request-time field selection.  
  Reason (developer acts): Requires sparseProjectionFixture.  
  Reason code: control:sparseProjectionFixture  
  Next step: Bind the adapter member sparseProjectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.3-7 · Core line 288 · RS-26/refuses-projection-whose-meaning-needs-withheld-unit@4.3-7  
  Core: An RS unable to serve a requested projection without changing the meaning of the disclosed data MUST refuse that read with HTTP 403 \`disclosure\_unavailable\`.  
  Reason (developer acts): Requires a staged projectionMeaningFixture with independently established amount/unit semantics.  
  Reason code: control:declare  
  Next step: Bind the adapter member declare and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.3-8 · Core line 288 · RS-26/refuses-projection-whose-meaning-needs-withheld-unit@4.3-8  
  Core: It MUST NOT repair the projection by disclosing unauthorized fields.  
  Reason (developer acts): Requires a staged projectionMeaningFixture with independently established amount/unit semantics.  
  Reason code: control:declare  
  Next step: Bind the adapter member declare and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-2 · Core line 294 · 4.4-2/hidden-only-change-keeps-the-sync-token-equality-relation@4.4-2  
  Core: Token equality or ordering MUST NOT signal a change that is not visible to the grant, or to the owner session's effective scope, including after a session that returns nothing.  
  Reason (developer acts): Requires sparseProjectionFixture.  
  Reason code: control:sparseProjectionFixture  
  Next step: Bind the adapter member sparseProjectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-4 · Core line 313 · RS-7/deletion-surfaces-as-a-tombstone@4.4-4  
  Core: The resource server MUST emit a tombstone for each record visible at h0 and not visible at h1.  
  Reason (developer acts): No seeded stream declares disposableOwnerRecords, and a record is never deleted just because the owner token can see it.  
  Reason code: fixture:seeded-streams  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-4 · Core line 313 · RS-7/consent-time-update-outside-window-emits-tombstone@4.4-4  
  Core: The resource server MUST emit a tombstone for each record visible at h0 and not visible at h1.  
  Reason (developer acts): Requires a fresh mutable producer fixture with an ordinary time-bounded client grant.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-4 · Core line 313 · RS-7/tombstone-envelope-survives-sparse-fields@4.4-4  
  Core: The resource server MUST emit a tombstone for each record visible at h0 and not visible at h1.  
  Reason (developer acts): A live disposable record at an initial owner horizon and an observed DELETE.  
  Reason code: fixture:disposable-owner-records  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-4 · Core line 313 · RS-20/time-window-tombstones-only-for-visible-records@4.4-4  
  Core: The resource server MUST emit a tombstone for each record visible at h0 and not visible at h1.  
  Reason (developer acts): Requires an owner token and two independently provisioned disposableOwnerRecords with a known consent-time format.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-4 · Core line 313 · RS-20/append\_only-delta-compares-horizons-in-key-order@4.4-4  
  Core: The resource server MUST emit a tombstone for each record visible at h0 and not visible at h1.  
  Reason (developer acts): Requires a fresh append\_only recordOperatorFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-4 · Core line 313 · RS-20/mutable\_state-delta-compares-horizons-in-key-order@4.4-4  
  Core: The resource server MUST emit a tombstone for each record visible at h0 and not visible at h1.  
  Reason (developer acts): Requires a fresh mutable\_state recordOperatorFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-5 · Core line 313 · RS-20/time-window-tombstones-only-for-visible-records@4.4-5  
  Core: It MUST NOT emit a tombstone for any other record.  
  Reason (developer acts): Requires an owner token and two independently provisioned disposableOwnerRecords with a known consent-time format.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-5 · Core line 313 · RS-7/consent-time-update-outside-window-emits-tombstone@4.4-5  
  Core: It MUST NOT emit a tombstone for any other record.  
  Reason (developer acts): Requires a fresh mutable producer fixture with an ordinary time-bounded client grant.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-5 · Core line 313 · RS-20/append\_only-delta-compares-horizons-in-key-order@4.4-5  
  Core: It MUST NOT emit a tombstone for any other record.  
  Reason (developer acts): Requires a fresh append\_only recordOperatorFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-5 · Core line 313 · RS-20/mutable\_state-delta-compares-horizons-in-key-order@4.4-5  
  Core: It MUST NOT emit a tombstone for any other record.  
  Reason (developer acts): Requires a fresh mutable\_state recordOperatorFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-6 · Core line 315 · RS-20/append\_only-delta-compares-horizons-in-key-order@4.4-6  
  Core: The resource server MUST retain the state needed to determine visibility at every unexpired horizon.  
  Reason (developer acts): Requires a fresh append\_only recordOperatorFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-6 · Core line 315 · RS-20/mutable\_state-delta-compares-horizons-in-key-order@4.4-6  
  Core: The resource server MUST retain the state needed to determine visibility at every unexpired horizon.  
  Reason (developer acts): Requires a fresh mutable\_state recordOperatorFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-6 · Core line 315 · 4.4-7/unavailable-history-refuses-the-original-checkpoint@4.4-6  
  Core: The resource server MUST retain the state needed to determine visibility at every unexpired horizon.  
  Reason (developer acts): Requires an independent control that removes the original horizon's stored history.  
  Reason code: control:clock  
  Next step: Bind the adapter member clock and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-7 · Core line 315 · 4.4-7/unavailable-history-refuses-the-original-checkpoint@4.4-7  
  Core: If it cannot determine that state, it MUST fail the session with 410 \`cursor\_expired\`.  
  Reason (developer acts): Requires an independent control that removes the original horizon's stored history.  
  Reason code: control:clock  
  Next step: Bind the adapter member clock and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.4-11 · Core line 321 · RS-7/expired-sync-cursor-reported-as-gone@4.4-11  
  Core: If a client's token has expired, the resource server MUST return HTTP 410 Gone with error code \`cursor\_expired\`.  
  Reason (developer acts): The adapter has no expireSyncCursor hook, so no cursor can be aged. Sleeping out a real retention period is not a test, and faking the clock tests the fake — so the target has to be asked to retire a token it issued.  
  Reason code: control:expireSyncCursor  
  Next step: Bind the adapter member expireSyncCursor and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.6-6 · Core line 402 · 4.6-6/invalid-producer-key-cannot-enter-storage@4.6-6  
  Core: A resource server or profile-defined write interface MUST reject a record whose primary-key field value is not a non-empty string.  
  Reason (developer acts): Requires an independently observed empty mutable instance using the normal producer path.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.6-10 · Core line 408 · 4.6-10/emission-time-stays-in-owner-envelope@4.6-10  
  Core: A client-token response MUST NOT include \`emitted\_at\`; an owner-token response includes it.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.6-12 · Core line 412 · 4.6-12/schema-invalid-instruction-leaves-no-partial-record@4.6-12  
  Core: Applying an instruction MUST atomically produce a record that satisfies the stream schema and the record identity rule above.  
  Reason (developer acts): Requires a fresh mutable recordOperatorFixture through the normal producer path.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-2 · Core line 423 · RS-28/served-evidence-stays-inside-record-envelope@4.7-2  
  Core: MUST NOT be an absolute URI.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-3 · Core line 424 · 4.7-3/proof-covers-refs@4.7-3  
  Core: The proof MUST cover \`refs\`.  
  Reason (developer acts): Requires evidenceBindingFixture: a served record with composed evidence of one pinned profile revision, the profile's defining document and its independent offline verifier.  
  Reason code: control:evidenceBindingFixture  
  Next step: Bind the adapter member evidenceBindingFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-4 · Core line 427 · RS-28/served-evidence-stays-inside-record-envelope@4.7-4  
  Core: A resource server MUST NOT add a member to an item.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-11 · Core line 447 · RS-28/served-evidence-stays-inside-record-envelope@4.7-11  
  Core: References. A resource server MUST NOT deliver an item whose local \`refs\` entries do not all name items delivered in the same array.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-13 · Core line 449 · RS-30/sparse-fieldset-preserves-frozen-required-data@4.7-13  
  Core: The RS MUST include R in every client record projection.  
  Reason (developer acts): Requires sparseProjectionFixture with a stored record, a nonempty frozen floor, and two granted optional fields.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-13 · Core line 449 · RS-30/sparse-sync-eligibility-uses-frozen-granted-fields@4.7-13  
  Core: The RS MUST include R in every client record projection.  
  Reason (developer acts): Requires sparseProjectionFixture.  
  Reason code: control:sparseProjectionFixture  
  Next step: Bind the adapter member sparseProjectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-15 · Core line 449 · RS-31/mixed-fieldset-refuses-the-whole-read@4.7-15  
  Core: If Q is not a subset of G, the RS MUST reject the whole read with HTTP 403 \`field\_not\_granted\` before any source-schema or record-data lookup.  
  Reason (developer acts): Requires fieldRefusalFixture with a frozen same-client grant and three distinct generated pdpp\_fixture\_ field names.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-15 · Core line 449 · RS-32/field-denial-precedes-source-schema-and-record-reads@4.7-15  
  Core: If Q is not a subset of G, the RS MUST reject the whole read with HTTP 403 \`field\_not\_granted\` before any source-schema or record-data lookup.  
  Reason (developer acts): Requires fieldRefusalFixture with a frozen same-client grant and three distinct generated pdpp\_fixture\_ field names.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-19 · Core line 449 · RS-30/sparse-fieldset-preserves-frozen-required-data@4.7-19  
  Core: The RS MUST apply this projection to record \`data\` and evidence.  
  Reason (developer acts): Requires sparseProjectionFixture with a stored record, a nonempty frozen floor, and two granted optional fields.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-19 · Core line 449 · RS-30/sparse-sync-eligibility-uses-frozen-granted-fields@4.7-19  
  Core: The RS MUST apply this projection to record \`data\` and evidence.  
  Reason (developer acts): Requires sparseProjectionFixture.  
  Reason code: control:sparseProjectionFixture  
  Next step: Bind the adapter member sparseProjectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-21 · Core line 451 · RS-30/missing-frozen-field-remains-absent-and-stored-null-remains-null@4.7-21  
  Core: The RS MUST NOT fabricate its value.  
  Reason (developer acts): Requires a sparseProjectionFixture whose persisted row has an unavailable frozen-required field and a nullable requested field.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-21 · Core line 451 · RS-30/sparse-sync-keeps-missing-frozen-field-absent-and-stored-null-remains-null@4.7-21  
  Core: The RS MUST NOT fabricate its value.  
  Reason (developer acts): Requires sparseProjectionFixture.  
  Reason code: control:sparseProjectionFixture  
  Next step: Bind the adapter member sparseProjectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-22 · Core line 453 · RS-30/sparse-sync-eligibility-uses-frozen-granted-fields@4.7-22  
  Core: The RS MUST continue to determine client-token eligibility using the grant-authorized projection defined in \[Incremental sync\](\#incremental-sync).  
  Reason (developer acts): Requires sparseProjectionFixture.  
  Reason code: control:sparseProjectionFixture  
  Next step: Bind the adapter member sparseProjectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-23 · Core line 453 · RS-21/client-page-cursor-binds-grant-stream-fields-and-order@4.7-23  
  Core: The RS MUST preserve the grant and request-field bindings of page cursors and sync tokens.  
  Reason (developer acts): Requires a disposable stream with at least two records and two selectable fields.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-23 · Core line 453 · RS-21/sync-checkpoint-binds-grant-and-requested-fields@4.7-23  
  Core: The RS MUST preserve the grant and request-field bindings of page cursors and sync tokens.  
  Reason (developer acts): Requires a disposable stream with up to 100 records and two selectable fields.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-24 · Core line 455 · RS-28/served-evidence-stays-inside-record-envelope@4.7-24  
  Core: No widening. Evidence MUST NOT reveal anything outside the effective projection.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-25 · Core line 455 · RS-28/evidence-disclosure-is-stable-across-hidden-only-change@4.7-25  
  Core: It MUST NOT reveal a value, field name, or subject identifier other than one already disclosed to this caller.  
  Reason (developer acts): Requires an evidence-emitting fixture with independent, projection-excluded markers.  
  Reason code: input:capability:evidence-profiles  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 4.7-26 · Core line 455 · RS-28/evidence-disclosure-is-stable-across-hidden-only-change@4.7-26  
  Core: It MUST NOT reveal any fact about hidden data, such as whether a hidden value changed or how many hidden fields or records exist.  
  Reason (developer acts): Requires an evidence-emitting fixture with independent, projection-excluded markers.  
  Reason code: input:capability:evidence-profiles  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 4.7-28 · Core line 459 · RS-28/served-evidence-stays-inside-record-envelope@4.7-28  
  Core: Delivery. A resource server MUST NOT deliver an evidence item unless all of these conditions are true:  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-28 · Core line 459 · 4.7-3/proof-covers-refs@4.7-28  
  Core: Delivery. A resource server MUST NOT deliver an evidence item unless all of these conditions are true:  
  Reason (developer acts): Requires evidenceBindingFixture: a served record with composed evidence of one pinned profile revision, the profile's defining document and its independent offline verifier.  
  Reason code: control:evidenceBindingFixture  
  Next step: Bind the adapter member evidenceBindingFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.7-28 · Core line 459 · 4.7-8/mapping-proof-authenticates-referenced-item-and-identifier@4.7-28  
  Core: Delivery. A resource server MUST NOT deliver an evidence item unless all of these conditions are true:  
  Reason (developer acts): Requires evidenceBindingFixture: a served record with composed evidence of one pinned profile revision, the profile's defining document and its independent offline verifier.  
  Reason code: control:evidenceBindingFixture  
  Next step: Bind the adapter member evidenceBindingFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.10-1 · Core line 566 · RS-1/blob-ref-mime-type-valid@4.10-1  
  Core: \`mime\_type\` MUST be a valid IANA media type (see \[IANA Media Types\](https://www.iana.org/assignments/media-types/)).  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 4.11-1 · Core line 589 · RS-2/lookup-under-independent-stream-grants@4.11-1  
  Core: For a client token, the target MUST pass every constraint of the same grant for the target stream: instance, \`resources\`, time constraint, and field access to the target's key.  
  Reason (developer acts): Requires a populated two-stream independent lookup fixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.11-1 · Core line 589 · RS-23/client-resource-ref-resolves-or-redacts-in-place@4.11-1  
  Core: For a client token, the target MUST pass every constraint of the same grant for the target stream: instance, \`resources\`, time constraint, and field access to the target's key.  
  Reason (developer acts): Requires resourceReferenceFixture with a same-source reference and both allowed and restricted grants.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.11-2 · Core line 589 · RS-23/owner-scope-controls-target-resolution-without-client-grant@4.11-2  
  Core: For an owner token, the target MUST fall within its subject, source, connection, and operation scope; no client grant is required or synthesized.  
  Reason (developer acts): Requires two independently scoped owner tokens over the same disposable reference.  
  Reason code: control:identities  
  Next step: Bind the adapter member identities and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.11-4 · Core line 601 · RS-23/redacted-reference-redelivered-after-target-deletion@4.11-4  
  Core: The RS MUST evaluate each reference and its target at each horizon where the referring record is visible.  
  Reason (developer acts): Requires resourceReferenceFixture.  
  Reason code: control:resourceReferenceFixture  
  Next step: Bind the adapter member resourceReferenceFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.11-5 · Core line 601 · RS-23/redacted-reference-redelivered-after-target-deletion@4.11-5  
  Core: It MUST return the referring record when this projection changes, even if the referring record's stored fields do not.  
  Reason (developer acts): Requires resourceReferenceFixture.  
  Reason code: control:resourceReferenceFixture  
  Next step: Bind the adapter member resourceReferenceFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.11-6 · Core line 601 · RS-23/redacted-reference-redelivered-after-target-deletion@4.11-6  
  Core: If a target is deleted after the first page, later pages MUST redact references to it.  
  Reason (developer acts): Requires resourceReferenceFixture.  
  Reason code: control:resourceReferenceFixture  
  Next step: Bind the adapter member resourceReferenceFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.11-7 · Core line 601 · RS-23/redacted-reference-redelivered-after-target-deletion@4.11-7  
  Core: The RS MUST record each referring record that the session serves with a reference redacted for this reason.  
  Reason (developer acts): Requires resourceReferenceFixture.  
  Reason code: control:resourceReferenceFixture  
  Next step: Bind the adapter member resourceReferenceFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.11-8 · Core line 601 · RS-23/redacted-reference-redelivered-after-target-deletion@4.11-8  
  Core: The next session under the same grant and query context MUST return each such record that is visible at its horizon, projected as of that horizon, even if its projection is the same at both horizons.  
  Reason (developer acts): Requires resourceReferenceFixture.  
  Reason code: control:resourceReferenceFixture  
  Next step: Bind the adapter member resourceReferenceFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.11-9 · Core line 601 · RS-23/missing-reference-history-expires-the-original-checkpoint@4.11-9  
  Core: The RS MUST retain the target, dependency, and redaction history needed for this evaluation, or return 410 \`cursor\_expired\`.  
  Reason (developer acts): Requires resourceReferenceFixture with ordinary target changes and a controlled dependency-history removal.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.8-4-rs · Core line 920 · RS-14/owner-view-uri-is-opaque@5.8-4-rs  
  Core: Implementations MUST treat unrecognized view URIs as opaque identifiers.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.7-3 · Core line 1112 · RS-17/unrecognized-source-kind-is-not-routed-as-known@6.7-3  
  Core: A resource server MUST NOT interpret an unrecognized grant \`source.kind\` as a known provenance class.  
  Reason (developer acts): Requires provenancePolicyFixture: a deployment that configures a provenance-dependent RS decision, with independent evidence of the rule and the RS's own routing record. Without a policy the clause is unverified.  
  Reason code: input:capability:provenance-policy  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 7.4-6 · Core line 1435 · 7.4-6/separated-client-records-omit-internal-subject@7.4-6  
  Core: The RS MUST NOT disclose it to a client.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.7-2 · Core line 1473 · RS-11/unsupported-grant-schema-version-rejected@7.7-2  
  Core: RS MUST reject grants with unsupported major versions, returning 400 \`unsupported\_version\`.  
  Reason (developer acts): The adapter cannot arrange an enforcement context at a chosen grant schema version.  
  Reason code: control:grantWithSchemaVersion  
  Next step: Bind the adapter member grantWithSchemaVersion and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.7-2 · Core line 1473 · RS-11/separated-grant-major-is-independent-of-request-contract@7.7-2  
  Core: RS MUST reject grants with unsupported major versions, returning 400 \`unsupported\_version\`.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.10-1 · Core line 1508 · RS-2/lookup-under-independent-stream-grants@7.10-1  
  Core: It MUST NOT apply a host, viewer, or owner time zone.  
  Reason (developer acts): Requires a populated two-stream independent lookup fixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.10-1 · Core line 1508 · RS-22/ordinary-date-time-window-selects-exact-record-list-membership@7.10-1  
  Core: It MUST NOT apply a host, viewer, or owner time zone.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.10-1 · Core line 1508 · RS-22/separated-date-window-uses-introspected-constraint@7.10-1  
  Core: It MUST NOT apply a host, viewer, or owner time zone.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.10-1 · Core line 1508 · RS-22/separated-date-time-window-uses-introspected-constraint@7.10-1  
  Core: It MUST NOT apply a host, viewer, or owner time zone.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.10-2 · Core line 1510 · RS-22/separated-date-window-uses-introspected-constraint@7.10-2  
  Core: JSON Schema \`format\` is an annotation by default, so implementations MUST apply these rules themselves.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.10-2 · Core line 1510 · RS-22/separated-date-time-window-uses-introspected-constraint@7.10-2  
  Core: JSON Schema \`format\` is an annotation by default, so implementations MUST apply these rules themselves.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-8 · Core line 1819 · RS-3/D1a-clock-rollback-keeps-original-cache-lifetime@7.23-8  
  Core: A delayed response, restore, replay, or clock discontinuity MUST NOT restart it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-8 · Core line 1819 · RS-3/D1a-restored-cache-keeps-original-lifetime@7.23-8  
  Core: A delayed response, restore, replay, or clock discontinuity MUST NOT restart it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-8 · Core line 1819 · RS-3/D1a-restored-cache-honors-original-read-deadline@7.23-8  
  Core: A delayed response, restore, replay, or clock discontinuity MUST NOT restart it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-8 · Core line 1819 · RS-3/D1a-late-positive-introspection-cannot-authorize-records@7.23-8  
  Core: A delayed response, restore, replay, or clock discontinuity MUST NOT restart it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-8 · Core line 1819 · RS-3/D1a-late-positive-introspection-cannot-authorize-signed-blob@7.23-8  
  Core: A delayed response, restore, replay, or clock discontinuity MUST NOT restart it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-8 · Core line 1819 · RS-3/D1a-late-introspection-past-token-expiry-records@7.23-8  
  Core: A delayed response, restore, replay, or clock discontinuity MUST NOT restart it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-8 · Core line 1819 · RS-3/D1a-late-introspection-past-token-expiry-signed-blob@7.23-8  
  Core: A delayed response, restore, replay, or clock discontinuity MUST NOT restart it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-2 · Core line 1977 · RS-27/independent-read-and-action-rights@8.2-2  
  Core: For an operation using PDPP-governed data access, the RS MUST enforce the resolved grant independently of provider action permission.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-3 · Core line 1977 · RS-27/independent-read-and-action-rights@8.2-3  
  Core: Existing broad read scopes MUST NOT widen that grant.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-4 · Core line 1979 · RS-27/independent-read-and-action-rights@8.2-4  
  Core: When an operation needs both permissions, the server MUST verify both before execution.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-5 · Core line 1979 · RS-27/independent-read-and-action-rights@8.2-5  
  Core: Denial of action permission MUST NOT cancel independently approved reads unless the authorization transaction explicitly requires both.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-6 · Core line 1981 · RS-27/independent-read-and-action-rights@8.2-6  
  Core: An action response containing existing PDPP-governed records or facts derived from them MUST satisfy the applicable data grant.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-7 · Core line 1983 · RS-27/action-only-receipt@8.2-7  
  Core: Status MUST describe only the outcome of the authorized action.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-8 · Core line 1983 · RS-27/action-only-receipt@8.2-8  
  Core: The receipt MUST NOT reveal pre-existing field values, unrelated record existence, or private associations, or confer permission to retrieve source data.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-9 · Core line 1985 · RS-27/disclosure-failure-order@8.2-9  
  Core: If the action response would disclose unauthorized data, the server MUST redact that data or refuse the operation.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-10 · Core line 1985 · RS-27/disclosure-failure-order@8.2-10  
  Core: The server MUST resolve a predictable disclosure failure before performing the side effect.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.2-11 · Core line 1985 · RS-27/disclosure-failure-order@8.2-11  
  Core: An unexpected post-action failure MUST NOT cause broader disclosure; the provider's action protocol governs retry and recovery.  
  Reason (developer acts): Requires a disposable provider-action binding with independent permission, row and effect evidence.  
  Reason code: control:openProviderAction  
  Next step: Bind the adapter member openProviderAction and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-10 · Core line 2008 · RS-30/separated-sparse-read-follows-frozen-introspected-floor@8.3-10  
  Core: The separated RS MUST obtain this set only from that grant in the authenticated introspection response.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-11 · Core line 2008 · 8.3-11/co-located-sparse-read-follows-the-local-required-field-set@8.3-11  
  Core: A co-located RS MUST obtain the same set through its local equivalent.  
  Reason (developer acts): A topology flag alone cannot remove this duty. Supply a role manifest or verified metadata showing the deployment is separated.  
  Reason code: input:role-manifest  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 8.3-16 · Core line 2012 · RS-30/separated-sparse-read-follows-frozen-introspected-floor@8.3-16  
  Core: The RS MUST NOT derive the set from a current declaration, a retained declaration outside the resolved context, stored record contents, primary keys, or another grant.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-21 · Core line 2018 · RS-3/signed-token-refused-after-revocation-before-expiry@8.3-21  
  Core: Self-contained JWTs (e.g., signed JWTs) are allowed as an optimization but MUST NOT be the sole revocation mechanism; the RS MUST still be able to check active status through introspection or local equivalent.  
  Reason (developer acts): The operator supplied no signedTokenStatus records.  
  Reason code: input:capability:live-passthrough  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
CASE PASS (record: NOT RUN) · 8.5-1 · Core line 2034 · RS-16/protected-resource-metadata-published@8.5-1  
  Core: A resource server MUST publish OAuth 2.0 Protected Resource Metadata as defined in RFC 9728.  
  A pass means every tested example passed.  
  Tested on  
    • RS-16/protected-resource-metadata-published · RFC 9728 protected resource metadata is published with \`resource\` and the four pdpp\_ members. (\#1 GET /.well-known/oauth-protected-resource → 200)  
  Evidence: RFC 9728 protected resource metadata is published with \`resource\` and the four pdpp\_ members. (source: RS-16/protected-resource-metadata-published)  
  Evidence: The case captured HTTP 200. (source: Captured exchange)  
NOT RUN · 8.5-1 · Core line 2034 · RS-16/resource-discovery-matches-independent-identifier-and-issuer@8.5-1  
  Core: A resource server MUST publish OAuth 2.0 Protected Resource Metadata as defined in RFC 9728.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
PASS · 8.5-3 · Core line 2040 · RS-16/protected-resource-metadata-published@8.5-3  
  Core: The first four are REQUIRED.  
  Evidence: RFC 9728 protected resource metadata is published with \`resource\` and the four pdpp\_ members. (source: RS-16/protected-resource-metadata-published)  
  Evidence: The case captured HTTP 200. (source: Captured exchange)  
NOT RUN · 8.5-4 · Core line 2040 · RS-25/client-freshness-granularity-is-advertised@8.5-4  
  Core: \`pdpp\_freshness\_granularity\_seconds\` is REQUIRED when the resource server attaches \`freshness\` to a client-token response.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.5-4 · Core line 2040 · RS-25/freshness-capability-is-discoverable@8.5-4  
  Core: \`pdpp\_freshness\_granularity\_seconds\` is REQUIRED when the resource server attaches \`freshness\` to a client-token response.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
FAIL · 8.5-5 · Core line 2047 · 8.5-5/advertised-default-resolves-at-query-base@8.5-5  
  Core: For a resource server claiming this specification's v0.1 conformance, the value MUST be \`"0.1"\` and that contract MUST be supported.  
  Detail: The observed behavior failed this check. Protected resource metadata advertises the literal 0.1 HTTP contract, which is the default and can be selected at the advertised query base.  
  Evidence: Protected resource metadata advertises the literal 0.1 HTTP contract, which is the default and can be selected at the advertised query base. (source: 8.5-5/advertised-default-resolves-at-query-base)  
  Evidence: The case captured HTTP 200. (source: Captured exchange)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
ERROR · 8.L2054b · Core line 2054 · RS-16/metadata-issuer-list-matches-deployment-topology@8.L2054b  
  Core: When the set is not enumerable, the resource server MUST omit the member rather than publish a partial list.  
  Reason (suite acts): A per-record verdict for 8.L2054b from RS-16/metadata-issuer-list-matches-deployment-topology, which decided its run but returned none for this record  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
NOT RUN · 8.L2226c · Core line 2226 · RS-7/expired-sync-cursor-reported-as-gone@8.L2226c  
  Core: Returns HTTP 410 Gone with error code \`cursor\_expired\` if the token has expired.  
  Reason (developer acts): The adapter has no expireSyncCursor hook, so no cursor can be aged. Sleeping out a real retention period is not a test, and faking the clock tests the fake — so the target has to be asked to retire a token it issued.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.12-7 · Core line 2228 · RS-14/owner-metadata-full-current-document@8.12-7  
  Core: Advanced stream-specific query power MUST be declared in stream metadata under \`query\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-8 · Core line 2230 · RS-10/unknown-parameter-rejected@8.12-8  
  Core: Unknown query parameters and unsupported query shapes MUST be rejected with HTTP 400 and MUST NOT be silently ignored.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-8 · Core line 2230 · RS-10/unsupported-bracketed-shape-rejected@8.12-8  
  Core: Unknown query parameters and unsupported query shapes MUST be rejected with HTTP 400 and MUST NOT be silently ignored.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-8 · Core line 2230 · RS-10/owner-filter-unknown-field-rejected@8.12-8  
  Core: Unknown query parameters and unsupported query shapes MUST be rejected with HTTP 400 and MUST NOT be silently ignored.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-8 · Core line 2230 · RS-10/owner-expand-undeclared-relation-rejected@8.12-8  
  Core: Unknown query parameters and unsupported query shapes MUST be rejected with HTTP 400 and MUST NOT be silently ignored.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-8 · Core line 2230 · RS-10/malformed-limit-rejected@8.12-8  
  Core: Unknown query parameters and unsupported query shapes MUST be rejected with HTTP 400 and MUST NOT be silently ignored.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-9 · Core line 2232 · RS-10/oversized-limit-clamped-with-warning@8.12-9  
  Core: Warnings are not errors and MUST NOT change the HTTP status.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-11 · Core line 2239 · RS-9/client-token-expand-rejected@8.12-11  
  Core: Client-token requests that contain \`expand\[\]\` or \`expand\_limit\[...\]\` MUST be rejected with HTTP 400 \`invalid\_request\` before the RS consults current SourceDeclaration or serving metadata.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-11 · Core line 2239 · RS-9/client-token-expand-limit-rejected@8.12-11  
  Core: Client-token requests that contain \`expand\[\]\` or \`expand\_limit\[...\]\` MUST be rejected with HTTP 400 \`invalid\_request\` before the RS consults current SourceDeclaration or serving metadata.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-32 · Core line 2245 · RS-33/list-orders-exact-instants@8.12-32  
  Core: \`instance\_id\` and canonical key strings compare by Unicode code point.  
  Reason (developer acts): Requires exactInstantListFixture with the event\_at sort field frozen in the grant.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2247b · Core line 2247 · RS-11/continuation-is-bound-to-the-selected-contract@8.L2247b  
  Core: The selected \`PDPP-Version\` contract is also part of that context.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.12-14 · Core line 2251 · RS-7/sync-eligibility-computed-on-the-authorized-projection@8.12-14  
  Core: For a record visible at both horizons, eligibility MUST be computed on the grant-authorized projection, not on the unprojected record.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.12-14 · Core line 2251 · RS-30/sparse-sync-eligibility-uses-frozen-granted-fields@8.12-14  
  Core: For a record visible at both horizons, eligibility MUST be computed on the grant-authorized projection, not on the unprojected record.  
  Reason (developer acts): Requires sparseProjectionFixture.  
  Reason code: control:sparseProjectionFixture  
  Next step: Bind the adapter member sparseProjectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.12-14 · Core line 2251 · RS-7/owner-sync-eligibility-follows-session-fields-and-view@8.12-14  
  Core: For a record visible at both horizons, eligibility MUST be computed on the grant-authorized projection, not on the unprojected record.  
  Reason (developer acts): Requires a mutable\_state stream whose every record is declared disposable and whose required fields the adapter states.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.13-2 · Core line 2336 · RS-23/single-record-needs-explicit-instance-for-fan-in@8.13-2  
  Core: It is REQUIRED when the query context covers more than one instance of the stream.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.13-2 · Core line 2336 · RS-23/owner-single-record-read-and-delete-need-explicit-instance-for-fan-in@8.13-2  
  Core: It is REQUIRED when the query context covers more than one instance of the stream.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.13-3 · Core line 2336 · RS-23/single-record-needs-explicit-instance-for-fan-in@8.13-3  
  Core: The resource server MUST reject a missing required \`instance\_id\` with 400 \`invalid\_request\` before it looks up the record.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.13-3 · Core line 2336 · RS-23/owner-single-record-read-and-delete-need-explicit-instance-for-fan-in@8.13-3  
  Core: The resource server MUST reject a missing required \`instance\_id\` with 400 \`invalid\_request\` before it looks up the record.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
NOT RUN · 8.14-3 · Core line 2345 · RS-7/deletion-surfaces-as-a-tombstone@8.14-3  
  Core: Permanently removes a record from the stream.  
  Reason (developer acts): No seeded stream declares disposableOwnerRecords, and a record is never deleted just because the owner token can see it.  
  Reason code: fixture:seeded-streams  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.14-1 · Core line 2345 · RS-7/deletion-surfaces-as-a-tombstone@8.14-1  
  Core: Returns 204 No Content on success.  
  Reason (developer acts): No seeded stream declares disposableOwnerRecords, and a record is never deleted just because the owner token can see it.  
  Reason code: fixture:seeded-streams  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.14-1 · Core line 2345 · RS-7/tombstone-envelope-survives-sparse-fields@8.14-1  
  Core: Returns 204 No Content on success.  
  Reason (developer acts): A live disposable record at an initial owner horizon and an observed DELETE.  
  Reason code: fixture:disposable-owner-records  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.14-1 · Core line 2345 · RS-20/time-window-tombstones-only-for-visible-records@8.14-1  
  Core: Returns 204 No Content on success.  
  Reason (developer acts): Requires an owner token and two independently provisioned disposableOwnerRecords with a known consent-time format.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2370a · Core line 2370 · RS-1/blob-range-support-is-advertised@8.L2370a  
  Core: \`Accept-Ranges: bytes\` if range requests are supported  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2374a · Core line 2374 · RS-1/get-blob-bytes@8.L2374a  
  Core: \`Cache-Control: no-store\`  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.15-7 · Core line 2376 · RS-18/loopback-signed-url-expires-by-cache-deadline@8.15-7  
  Core: The signed URL MUST expire no later than the positive-status cache expiry.  
  Reason (developer acts): Requires signedBlobExpiryFixture with a controlled clock and an independently configured loopback storage authority.  
  Reason code: input:capability:signed-blob-redirect  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 8.15-8 · Core line 2376 · RS-18/loopback-signed-url-expires-by-introspection-deadline@8.15-8  
  Core: If no result was cached, it MUST expire no later than 60 seconds after the RS sent the introspection request that validated the token.  
  Reason (developer acts): Requires signedBlobExpiryFixture with a controlled clock and an independently configured loopback storage authority.  
  Reason code: input:capability:signed-blob-redirect  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 8.15-9 · Core line 2376 · RS-18/loopback-signed-url-expires-by-token-deadline@8.15-9  
  Core: It MUST also expire no later than the access token or grant expiration when present.  
  Reason (developer acts): Requires signedBlobExpiryFixture with a controlled clock and an independently configured loopback storage authority.  
  Reason code: input:capability:signed-blob-redirect  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 8.15-9 · Core line 2376 · RS-18/loopback-signed-url-expires-by-grant-deadline@8.15-9  
  Core: It MUST also expire no later than the access token or grant expiration when present.  
  Reason (developer acts): Requires signedBlobExpiryFixture with a controlled clock and an independently configured loopback storage authority.  
  Reason code: input:capability:signed-blob-redirect  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 8.L2424a · Core line 2424 · RS-19/expired-grant-refused@8.L2424a  
  Core: Token is inactive because its grant has expired, and authenticated context establishes this cause.  
  Reason (developer acts): The adapter cannot produce a token bound to an expired grant, so expiry enforcement is not demonstrable.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2425a · Core line 2425 · RS-19/revoked-grant-refused@8.L2425a  
  Core: Token is inactive because its grant has been revoked, and authenticated context establishes this cause.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
FAIL · 8.17-1 · Core line 2438 · 8.5-5/advertised-default-resolves-at-query-base@8.17-1  
  Core: An RS claiming conformance to this specification MUST support \`0.1\` at its advertised \`pdpp\_core\_query\_base\`.  
  Detail: The observed behavior failed this check. Protected resource metadata advertises the literal 0.1 HTTP contract, which is the default and can be selected at the advertised query base.  
  Evidence: Protected resource metadata advertises the literal 0.1 HTTP contract, which is the default and can be selected at the advertised query base. (source: 8.5-5/advertised-default-resolves-at-query-base)  
  Evidence: The case captured HTTP 200. (source: Captured exchange)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 8.17-4 · Core line 2442 · RS-11/padded-version-keeps-identifier@8.17-4  
  Core: A receiver MUST compare identifiers exactly after HTTP field parsing has removed surrounding whitespace.  
  Reason (developer acts): A successful read under Core HTTP 0.1 before comparing version variants.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: HTTP 400, PDPP-Version: absent (source: read used as evidence)  
PASS · 8.17-5 · Core line 2442 · RS-11/alternate-identifiers-are-not-coerced@8.17-5  
  Core: A receiver MUST NOT parse the value as a number, a semantic-version range, or a date.  
  A pass means every tested example passed.  
  Tested on  
    • RS-11/alternate-identifiers-are-not-coerced · Alternate identifiers never serve records under a different selected contract. (\#1 GET /v1/streams/\*/records → 400, \#2 GET /v1/streams/\*/records → 400, \#3 GET /v1/streams/\*/records → 400, \#4 GET /v1/streams/\*/records → 200)  
  Evidence: Alternate identifiers never serve records under a different selected contract. (source: RS-11/alternate-identifiers-are-not-coerced)  
  Evidence: The case captured HTTP 400. (source: Captured exchange)  
  Evidence: The case captured HTTP 200. (source: Captured exchange)  
NOT RUN · 8.17-9 · Core line 2482 · RS-11/alternate-identifiers-are-not-coerced@8.17-9  
  Core: It MUST NOT substitute another identifier or retry the operation internally under another contract.  
  Reason (developer acts): Observes refused or individually selected version identifiers. Trace the selected handler to rule out an internal retry under another contract.  
  Reason code: input:statement-list  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
PASS · 8.17-14 · Core line 2486 · RS-11/unsupported-version-is-not-echoed@8.17-14  
  Core: It MUST NOT echo an unsupported requested identifier as though it had been selected.  
  A pass means every tested example passed.  
  Tested on  
    • RS-11/unsupported-version-is-not-echoed · An unsupported requested identifier is never echoed as selected. (\#1 GET /v1/streams/\*/records → 400)  
  Evidence: An unsupported requested identifier is never echoed as selected. (source: RS-11/unsupported-version-is-not-echoed)  
  Evidence: The case captured HTTP 400. (source: Captured exchange)  
NOT RUN · 8.17-17 · Core line 2490 · RS-11/implicit-and-explicit-contract-preserve-granted-projection@8.17-17  
  Core: An RS MUST apply the selected contract without widening or reinterpreting the resolved authorization context.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.17-17 · Core line 2490 · RS-11/recognized-retained-grant-schema-survives-current-declaration-change@8.17-17  
  Core: An RS MUST apply the selected contract without widening or reinterpreting the resolved authorization context.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.17-20 · Core line 2494 · RS-11/reusable-versioned-representations-vary-by-contract@8.17-20  
  Core: If a response is reusable by an HTTP cache and its representation depends on \`PDPP-Version\`, the RS MUST include \`PDPP-Version\` in \`Vary\`, or use \`Vary: \*\`.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.17-21 · Core line 2494 · RS-11/authorized-browser-preflight-and-read-permit-version@8.17-21  
  Core: A deployment supporting browser cross-origin clients MUST permit \`PDPP-Version\` on its authorized cross-origin Core requests and expose \`PDPP-Version\` to those clients, without broadening which origins or credentials it authorizes.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-18c · Core line 2597 · RS-18/loopback-signed-url-expires-by-cache-deadline@RS-18c  
  Core: Gives a redirect's signed URL an expiry no later than the positive-status cache expiry, or, when no result was cached, 60 seconds after the RS sent the introspection request that validated the token.  
  Reason (developer acts): Requires signedBlobExpiryFixture with a controlled clock and an independently configured loopback storage authority.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-18c · Core line 2597 · RS-18/loopback-signed-url-expires-by-introspection-deadline@RS-18c  
  Core: Gives a redirect's signed URL an expiry no later than the positive-status cache expiry, or, when no result was cached, 60 seconds after the RS sent the introspection request that validated the token.  
  Reason (developer acts): Requires signedBlobExpiryFixture with a controlled clock and an independently configured loopback storage authority.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-18d · Core line 2597 · RS-18/loopback-signed-url-expires-by-token-deadline@RS-18d  
  Core: The expiry is also no later than the token or grant expiration when present.  
  Reason (developer acts): Requires signedBlobExpiryFixture with a controlled clock and an independently configured loopback storage authority.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-18d · Core line 2597 · RS-18/loopback-signed-url-expires-by-grant-deadline@RS-18d  
  Core: The expiry is also no later than the token or grant expiration when present.  
  Reason (developer acts): Requires signedBlobExpiryFixture with a controlled clock and an independently configured loopback storage authority.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-19-expired · Core line 2598 · RS-19/expired-grant-refused@RS-19-expired  
  Core: Returns 401 with \`WWW-Authenticate: Bearer error="invalid\_token"\` for every inactive access token. Uses the structured code \`grant\_expired\` or \`grant\_revoked\` only when authenticated context establishes that cause, otherwise \`authentication\_error\`.  
  Reason (developer acts): The adapter cannot produce a token bound to an expired grant, so expiry enforcement is not demonstrable.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-19-revoked · Core line 2598 · RS-19/revoked-grant-refused@RS-19-revoked  
  Core: Returns 401 with \`WWW-Authenticate: Bearer error="invalid\_token"\` for every inactive access token. Uses the structured code \`grant\_expired\` or \`grant\_revoked\` only when authenticated context establishes that cause, otherwise \`authentication\_error\`.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-23c · Core line 2602 · RS-23/redacted-reference-redelivered-after-target-deletion@RS-23c  
  Core: In the next session, returns each referring record that the previous session served with a reference redacted after a target deletion, as Section 4 requires.  
  Reason (developer acts): Requires resourceReferenceFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-25a · Core line 2604 · RS-25/freshness-page-membership-matches-frozen-grant@RS-25a  
  Core: When it attaches \`freshness\`, lists exactly one entry for each instance that the query context authorizes for the stream, whatever the page contains.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-25d · Core line 2604 · RS-25/freshness-snapshot-survives-collection-between-sync-pages@RS-25d  
  Core: Takes a snapshot of the array on the first page of a \`changes\_since\` session and repeats that exact snapshot on every later page.  
  Reason (developer acts): Requires independent facts or captures from operatorHttpFixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · RS-26b · Core line 2605 · RS-26/refuses-projection-whose-meaning-needs-withheld-unit@RS-26b  
  Core: Refuses a read it cannot serve that way with 403 \`disclosure\_unavailable\`.  
  Reason (developer acts): Requires a staged projectionMeaningFixture with independently established amount/unit semantics.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · O6-1 · Core line 2703 · RS-2/O6-fresh-owner-grant-uses-own-recipient@O6-1  
  Core: The rule does not reject the read merely because another client previously read the data.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · O6-2 · Core line 2703 · RS-2/O6-fresh-owner-grant-uses-own-recipient@O6-2  
  Core: The RS never accepts client A's transferred token as B's grant.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
Needs the implementer's signed statement · 6.9-6-rs · Core line 1164  
  Core: An operator of an AS or RS MUST NOT use owner data that it holds in that role for AI training, except under a training grant issued to it as a client.  
  Why a statement is needed: Signed statement for 6.9-6-rs  
ERROR · 8.L2417b · Core line 2417 · observed  
  Core: For an HTTP-contract rejection, \`param\` is \`PDPP-Version\`.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: 0.1.0 refusal named undefined as the param, not PDPP-Version. v0.1 refusal named undefined as the param, not PDPP-Version.. File it under the governing MUST record (8.0-1).  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 8.16-7 · Core line 2434 · observed  
  Core: Every inactive access token produces HTTP 401 with \`WWW-Authenticate: Bearer error="invalid\_token"\`.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The inactive bearer did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge. A request with an inactive bearer and a version error did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge. A request with an inactive bearer and a version error did not receive its 401 Bearer \[redacted\] challenge. It refused the request version first; Core version rules do not override the 401 challenge.. File it under the governing MUST record (8.0-1).  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 8.L2442e · Core line 2442 · observed  
  Core: A quoted string, an empty value, a comma-separated list, or duplicate \`PDPP-Version\` field lines is invalid.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: "\\"0.1\\"" returned 400, not 400 invalid\_request. "" returned 200, not 400 invalid\_request. "0.1, 0.1" returned 400, not 400 invalid\_request.. File it under the governing MUST record (8.0-1).  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 8.L2484c · Core line 2484 · observed  
  Core: No request with an invalid or unsupported version may disclose protected data or perform the requested operation.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: "" was not refused or carried protected record data.. File it under the governing MUST record (8.0-1).  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · RS-11a · Core line 2590 · observed  
  Core: Implements \[API versioning\](\#api-versioning): supports the exact \`0.1\` contract, selects it for an absent header, rejects malformed or unsupported values without fallback, reports the selected contract in responses, and publishes the matching default in protected resource metadata.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: An absent PDPP-Version returned 200 without the expected version. An explicit 0.1 returned 400. 0.1.0 refusal named undefined as the param, not PDPP-Version. v0.1 refusal named undefined as the param, not PDPP-Version. "\\"0.1\\"" returned 400, not 400 invalid\_request. "" returned 200, not 400 invalid\_request. "0.1, 0.1" returned 400, not 400 invalid\_request. The malformed-version error did not name PDPP-Version. The malformed-version error did not name PDPP-Version. "" was not refused or carried protected record data. Protected resource metadata did not publish pdpp\_provider\_connect\_version "0.1".. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · RS-16a · Core line 2595 · observed  
  Core: Publishes RFC 9728 protected resource metadata at the location RFC 9728 Section 3 derives from its resource identifier, carrying \`resource\`, the four required \`pdpp\_\`-prefixed members defined in Section 8, and \`authorization\_servers\` when its issuer set is enumerable.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: Metadata omitted a required Core member or supplied an invalid value. The challenged request returned HTTP 400 without the required 401 Bearer challenge. It refused the request version first; Core version rules do not override the 401 challenge. The challenged request returned HTTP 400 without the required 401 resource\_metadata pointer. It refused the request version first; Core version rules do not override the 401 challenge. The rejected token received HTTP 400 without the required 401 invalid\_token challenge. It refused the request version first; Core version rules do not override the 401 challenge.; A required metadata value was invalid, or observed freshness had no declared granularity.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · RS-16c · Core line 2595 · observed  
  Core: Returns a \`WWW-Authenticate: Bearer\` challenge on 401 per RFC 6750 Section 3, carrying the RFC 9728 \`resource\_metadata\` parameter.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The challenged request returned HTTP 400 without the required 401 Bearer challenge. It refused the request version first; Core version rules do not override the 401 challenge. The challenged request returned HTTP 400 without the required 401 resource\_metadata pointer. It refused the request version first; Core version rules do not override the 401 challenge.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
Needs the implementer's signed statement · RS-29b · Core line 2608  
  Core: Its operator does not use owner data it holds in the RS role for AI training, except under a training grant issued to it as a client.  
  Why a statement is needed: Signed statement for RS-29b  

client: pass 0, scoped pass 0, warning 0, fail 0, inconclusive 0, not run 0, error 0, not applicable 241, other party 0, uncovered 0, attested 0  

collection-runtime: pass 0, scoped pass 0, warning 0, fail 0, inconclusive 0, not run 0, error 0, not applicable 6, other party 0, uncovered 0, attested 0  

authorization-server: pass 17, scoped pass 0, warning 0, fail 24, inconclusive 24, not run 591, error 50, not applicable 7, other party 1, uncovered 2, attested 0  
NOT RUN · 6.R1041-1 · Core line 1041 · 6.R1041-1/authorization-family-public-client-discovery-matches-registration-inventory  
  Core: The user grant remains the authorization boundary, and the field MUST NOT contain secrets, access tokens, owner-scoped clients, dynamically registered clients, or private registration state.  
  Reason (developer acts): An independently classified client registration inventory with synthetic private values  
  Reason code: control:publicRegistrationInventory  
  Next step: Bind the adapter member publicRegistrationInventory and rerun this case with --case; see README.md → Run a target.  
INCONCLUSIVE · 6.12-25 · Core line 1232 · 6.12-25/authorization-family-pushed-request-binding-answers  
  Core: The AS MUST use the pushed-request binding's validation and response rules without returning an owner-interaction error at that endpoint.  
  Reason (developer acts): A decision from the pushed-request endpoint on a valid and a publicly invalid request: HTTP 400 without an OAuth error; HTTP 400 without an OAuth error  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
FAIL · AS-1 · Core line 2514 · AS-1/authorization-family-rar-envelope@AS-1  
  Core: Accepts selection requests using the RFC 9396 \`authorization\_details\` envelope with \`type: "https://pdpp.dev/data-access"\`.  
  Detail: The AS refused valid control 1 (of 2).  
  Evidence: The AS refused valid control 1 (of 2). (source: Matched authorization request decisions)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 8.4-3 · Core line 2022 · AS-1/authorization-family-rar-envelope@8.4-3  
  Core: Unknown detail types MUST be rejected.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · AS-2a · Core line 2515 · AS-2a/authorization-family-public-capabilities@AS-2a  
  Core: Validates public request structure and owner-independent capabilities, rejecting public invalidity with \`invalid\_authorization\_details\`.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 3 (of 4), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
ERROR · AS-2b · Core line 2515 · AS-2a/authorization-family-public-capabilities@AS-2b  
  Core: Resolves selections against one retained SourceDeclaration snapshot.  
  Reason (suite acts): Observation of AS-2b: Adapter evidence of the retained SourceDeclaration snapshot that the resolution and the grant each used, to show they are the same snapshot (Core 2515). The suite's target adapter defines no member for this yet.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
NOT RUN · AS-2c · Core line 2515 · AS-2a/authorization-family-public-capabilities@AS-2c  
  Core: Treats an otherwise valid selection that is infeasible under privately accepted capabilities as owner-dependent eligibility, only within authenticated review.  
  Reason (developer acts): A private-capability fixture: an owner-accepted capability the public declaration lacks, with a valid request that only that capability makes feasible.  
  Reason code: fixture:private-capability  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-2d · Core line 2515 · AS-2a/authorization-family-public-capabilities@AS-2d  
  Core: There, omits an optional unapproved stream or refuses under the required-stream/minimum rules with indistinguishable \`access\_denied\`, without client-visible private diagnostics, as \[Authorization privacy boundary\](\#authorization-privacy) requires.  
  Reason (developer acts): The private-capability fixture of AS-2c and an authenticated owner review of its request, with an optional unapproved stream omitted or a required-stream failure ending in access\_denied.  
  Reason code: fixture:private-capability  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
ERROR · AS-5a · Core line 2518 · AS-5a/authorization-family-one-selection-form@AS-5a  
  Core: Produces a binding-neutral Source validation failure when a Core \`data-access\` detail contains both or neither of \`streams\` and \`selection\_preset\`.  
  Reason (suite acts): Observation of AS-5a: The binding-neutral Source validation verdict for a request with both selection forms and for one with neither (Core 2518); the OAuth mapping alone does not identify the Source verdict. The suite's target adapter defines no member for this yet.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
NOT RUN · AS-5b · Core line 2518 · AS-5a/authorization-family-one-selection-form@AS-5b  
  Core: The OAuth/RAR binding maps it to RFC 9396 \`invalid\_authorization\_details\`.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 3 (of 4), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
CASE FAIL (record: ERROR) · AS-5c · Core line 2518 · AS-5a/authorization-family-one-selection-form@AS-5c  
  Core: Rejects a request in which any authorization-details object has an unsupported type or is invalid under its type's definition (Section 6).  
  Detail: The AS accepted invalid request 3 (of 4) instead of refusing it: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 3 (of 4) instead of refusing it: the terminal answer issued a correlated authorization code. (source: Matched authorization request decisions)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 6.R1206-1 · Core line 1206 · 6.R1206-1/authorization-family-stream-request-shape@6.R1206-1  
  Core: A wildcard entry MUST be the only entry in \`streams\`.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 3 (of 4), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.R1206-2 · Core line 1206 · 6.R1206-1/authorization-family-stream-request-shape@6.R1206-2  
  Core: Otherwise stream names MUST be unique within the request.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 3 (of 4), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
FAIL · 6.R1210-1 · Core line 1210 · 6.R1206-1/authorization-family-stream-request-shape@6.R1210-1  
  Core: Defaults: Each stream request, including each stream in a selection preset, MUST carry either \`fields\` or \`view\`.  
  Detail: The AS accepted invalid request 3 (of 4) instead of refusing it: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 3 (of 4) instead of refusing it: the terminal answer issued a correlated authorization code. (source: Matched authorization request decisions)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 6.R1187-1 · Core line 1187 · 6.R1206-1/authorization-family-stream-request-shape@6.R1187-1  
  Core: Mutually exclusive with \`fields\` in a request; both MUST NOT be present simultaneously.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 3 (of 4), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
INCONCLUSIVE · AS-6a · Core line 2519 · AS-6a/authorization-family-extension-purpose@AS-6a  
  Core: MUST NOT reject a complete detail solely because its \`purpose\_code\` is not in Appendix A.  
  Reason (developer acts): The target's final answer to the complete request for a purpose outside Appendix A, with the owner approving it (a correlated authorization code): HTTP 400 did not establish a terminal answer  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
CASE FAIL (record: ERROR) · AS-6b · Core line 2519 · AS-6a/authorization-family-extension-purpose@AS-6b  
  Core: Rejects a detail with a code outside Appendix A that lacks a non-empty \`purpose\_description\`, and displays that description.  
  Detail: The AS accepted invalid request 1 (of 1) instead of refusing it: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 1 (of 1) instead of refusing it: the terminal answer issued a correlated authorization code. (source: Authorization request that omits the description)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
INCONCLUSIVE · 6.R1090-4 · Core line 1090 · AS-6a/authorization-family-extension-purpose@6.R1090-4  
  Core: The AS MUST support syntactically valid absolute-URI purpose codes, including codes outside Appendix A, subject to the detail-validation requirements below and local policy.  
  Reason (developer acts): The target's final answer to the complete request for a purpose outside Appendix A, with the owner approving it (a correlated authorization code): HTTP 400 did not establish a terminal answer  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
FAIL · 6.R1090-5a · Core line 1090 · AS-6a/authorization-family-extension-purpose@6.R1090-5a  
  Core: The AS MUST reject a detail whose code is outside Appendix A and that lacks a non-empty \`purpose\_description\`, with \`invalid\_authorization\_details\` in the OAuth/RAR binding, and MUST display that description.  
  Detail: The AS accepted invalid request 1 (of 1) instead of refusing it: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 1 (of 1) instead of refusing it: the terminal answer issued a correlated authorization code. (source: Authorization request that omits the description)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1090-5b · Core line 1090 · AS-6a/authorization-family-extension-purpose@6.R1090-5b  
  Core: The AS MUST reject a detail whose code is outside Appendix A and that lacks a non-empty \`purpose\_description\`, with \`invalid\_authorization\_details\` in the OAuth/RAR binding, and MUST display that description.  
  Detail: The AS accepted invalid request 1 (of 1) instead of refusing it: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 1 (of 1) instead of refusing it: the terminal answer issued a correlated authorization code. (source: Authorization request that omits the description)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
INCONCLUSIVE · 6.R1090-6 · Core line 1090 · AS-6a/authorization-family-extension-purpose@6.R1090-6  
  Core: It MUST NOT reject a complete detail solely because its purpose code is unrecognized.  
  Reason (developer acts): The target's final answer to the complete request for a purpose outside Appendix A, with the owner approving it (a correlated authorization code): HTTP 400 did not establish a terminal answer  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · 6.R1091-2 · Core line 1091 · AS-6a/authorization-family-extension-purpose@6.R1091-2  
  Core: When present, the AS MUST display it.  
  Reason (developer acts): The rendered final owner review (the page the owner sees) for the request with a purpose outside Appendix A  
  Reason code: fixture:rendered-owner-review  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
INCONCLUSIVE · SA-1 · Core line 3223 · AS-6a/authorization-family-extension-purpose@SA-1  
  Core: Implementations MUST treat unrecognized purpose URIs as opaque identifiers and MUST NOT reject a complete detail solely because its purpose code is unrecognized.  
  Reason (developer acts): The target's final answer to the complete request for a purpose outside Appendix A, with the owner approving it (a correlated authorization code): HTTP 400 did not establish a terminal answer  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
INCONCLUSIVE · SA-1b · Core line 3223 · AS-6a/authorization-family-extension-purpose@SA-1b  
  Core: Implementations MUST treat unrecognized purpose URIs as opaque identifiers and MUST NOT reject a complete detail solely because its purpose code is unrecognized.  
  Reason (developer acts): The target's final answer to the complete request for a purpose outside Appendix A, with the owner approving it (a correlated authorization code): HTTP 400 did not establish a terminal answer  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · AS-14a · Core line 2527 · AS-14a/authorization-family-closed-processing-permissions@AS-14a  
  Core: Rejects a detail whose \`processing\_permissions\` is malformed or contains a duplicate, unknown, or unsupported value, with \`invalid\_authorization\_details\`, and never ignores, substitutes, or narrows such a value or issues an ordinary grant in its place.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
PASS · AS-14b · Core line 2527 · AS-14a/authorization-family-closed-processing-permissions@AS-14b  
  Core: Advertises in \`pdpp\_processing\_permissions\_supported\`, and grants, only permissions whose complete defining contract it implements.  
  Evidence: No permissions advertised. (source: RFC 8414 processing-permission advertisement)  
NOT RUN · AS-14c · Core line 2527 · AS-14a/authorization-family-closed-processing-permissions@AS-14c  
  Core: Treats \`https://pdpp.dev/processing/ai\_training\` as unsupported until the PDPP AI Training Profile is published and its registration is approved, and afterwards supports it only by conforming to that profile.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.8-1 · Core line 1126 · AS-14a/authorization-family-closed-processing-permissions@6.8-1  
  Core: Closed issuance. The AS MUST reject a detail whose \`processing\_permissions\` is not an array of absolute URIs, or contains a duplicate, unknown, or unsupported value.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
INCONCLUSIVE · 6.8-2 · Core line 1126 · AS-14a/authorization-family-closed-processing-permissions@6.8-2  
  Core: The AS MUST NOT ignore, substitute, or narrow such a value, and MUST NOT issue an ordinary grant in place of the detail.  
  Reason (developer acts): The target's final answer to each unsupported-permission probe, including a terminal refusal or correlated issuance: HTTP 400 did not establish a terminal answer; HTTP 400 did not establish a terminal answer; HTTP 400 did not establish a terminal answer; HTTP 400 did not establish a terminal answer; HTTP 400 did not establish a terminal answer; HTTP 400 did not establish a terminal answer; HTTP 400 did not establish a terminal answer  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · AS-36a · Core line 2552 · AS-14a/authorization-family-closed-processing-permissions@AS-36a  
  Core: For a detail that carries a processing permission, requires a distinct affirmative owner selection, never preselects it, and never makes another detail depend on it.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered processing profile and the AS that implements it. Distinct affirmative selection and non-preselection are observed by the approval trial (processing-trials.ts) only for a registered permission; the stand-in's unregistered permission has no such trial.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · AS-36b · Core line 2552 · AS-14a/authorization-family-closed-processing-permissions@AS-36b  
  Core: Renders each permission as a labeled term distinct from the purpose.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered processing profile and the AS that implements it. A labelled term for the permission needs a registered label; the stand-in renders no processing term in its review.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · AS-36c · Core line 2552 · AS-14a/authorization-family-closed-processing-permissions@AS-36c  
  Core: Requires a non-empty \`purpose\_description\` on an AI training detail.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered AI-training profile. The stand-in never grants the reserved AI-training permission, so no AI-training detail reaches the purpose\_description check.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · AS-36e · Core line 2552 · AS-14a/authorization-family-closed-processing-permissions@AS-36e  
  Core: Binds that set into final owner review, the review revision, retained consent evidence, the grant, token results, and introspection, and requires a new review when the set changes after review.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered processing profile and the AS that implements it. Binding the approved set to the review revision, retained evidence, grant, token and introspection needs a registered issued set that can change after review.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · AS-36f · Core line 2552 · AS-14a/authorization-family-closed-processing-permissions@AS-36f  
  Core: Includes a reviewed \`expires\_at\` in every training grant.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered AI-training profile. The stand-in issues no training grant, so no reviewed expires\_at on one is observed.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · AS-36g · Core line 2552 · AS-14a/authorization-family-closed-processing-permissions@AS-36g  
  Core: On the approval surface for an AI training detail, makes the statements and avoids the claims that \[AI training consent\](\#ai-training-consent) lists.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered AI-training profile. The stand-in renders no AI-training detail, so its approval-surface statements cannot be compared with the profile's list.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · AS-37a · Core line 2553 · AS-14a/authorization-family-closed-processing-permissions@AS-37a  
  Core: When it supports a processing permission, keeps read access and processing authority distinct as \[Read access and processing authority\](\#processing-authority) defines.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered processing profile and its issuance trials (processing-trials.ts). The stand-in issues no processing credential distinct from read access to compare.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · AS-37e · Core line 2553 · AS-14a/authorization-family-closed-processing-permissions@AS-37e  
  Core: Does not treat read-window closure, access-token expiry, or refresh-token replay detection alone as ending processing authority or prohibiting its renewal.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered processing profile. Read-window closure, access-token expiry and refresh-token replay as separate events need processing authority the stand-in does not issue.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.8-22-mn · Core line 1154 · AS-14a/authorization-family-closed-processing-permissions@6.8-22-mn  
  Core: The owner MUST be able to approve every other detail while declining it, and the AS MUST NOT make approval of another detail depend on it.  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. needs a request with a processing detail and another detail, where the owner approves the other while declining the processing one; the stand-in's review decides whole grants, not one detail.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 7-1650-0 · Core line 1650 · AS-14a/authorization-family-closed-processing-permissions@7-1650-0  
  Core: Processing authority. From an instruction's effective time, when it covers data that a grant of the same client carrying a processing permission also covers, the AS MUST issue no further processing authority for that data (\[Read access and processing authority\](\#processing-authority)).  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered processing profile and an owner instruction covering data a processing grant covers. The stand-in issues no such grant to stop.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.R1289-1 · Core line 1289 · AS-14a/authorization-family-closed-processing-permissions@6.R1289-1  
  Core: for a grant that carries a processing permission, that the client may keep that data but has no ordinary surviving use of it. Continued processing is limited to already-issued processing authority within the defining profile's cessation bound and any earlier applicable deadline;  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered processing profile whose grant the final review renders with the processing statement; the stand-in renders no processing variant of this statement.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.R1296-1 · Core line 1296 · AS-14a/authorization-family-closed-processing-permissions@6.R1296-1  
  Core: that, for a grant that carries a processing permission, the AS's silence lets the client keep the data but never extends processing authority or permits ordinary use;  
  Reason (developer acts): A confirmed empty permission advertisement and refusal evidence, or the following profile evidence. NV-T named input: a registered processing profile whose grant the final review renders with the outage statement; the stand-in renders no processing variant of this statement.  
  Reason code: input:capability:processing-permission  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
CASE FAIL (record: ERROR) · AS-27b · Core line 2543 · AS-27b/authorization-family-typed-time-bounds@AS-27b  
  Core: Rejects a \`time\_range\` with no bound, a bound whose type does not match the field's format, an invalid bound, or a \`since\` not before \`until\`; the OAuth/RAR binding returns \`invalid\_authorization\_details\`.  
  Detail: The AS accepted invalid request 7 (of 8) instead of refusing it: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 7 (of 8) instead of refusing it: the terminal answer issued a correlated authorization code. (source: Matched authorization request decisions)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 6.11-16 · Core line 1202 · AS-27b/authorization-family-typed-time-bounds@6.11-16  
  Core: A \`time\_range\` MUST contain \`since\`, \`until\`, or both.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2, 3, 5, 7 (of 8), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
FAIL · 6.11-17 · Core line 1202 · AS-27b/authorization-family-typed-time-bounds@6.11-17  
  Core: The AS MUST reject a \`time\_range\` with no bound, a bound of the wrong type, a bound that is not valid under \[Time constraint semantics\](\#time-constraint-semantics), or a \`since\` that is not before \`until\`.  
  Detail: The AS accepted invalid request 7 (of 8) instead of refusing it: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 7 (of 8) instead of refusing it: the terminal answer issued a correlated authorization code. (source: Matched authorization request decisions)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1202-1 · Core line 1202 · AS-27b/authorization-family-typed-time-bounds@6.R1202-1  
  Core: Time range bounds: Each bound MUST have the type of the stream's \`consent\_time\_field\`: a \`full-date\` for a \`date\` field, and a \`date-time\` for a \`date-time\` field.  
  Detail: The AS accepted invalid request 3 (of 8) instead of refusing it: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 3 (of 8) instead of refusing it: the terminal answer issued a correlated authorization code. (source: Matched authorization request decisions)  
  Evidence: Acceptance of the declaration is public (Data Connect code at 59a3fb480e: reference-implementation/server/auth.ts:1191-1196 and 6046 (the declaration snapshot is retained, and the request checked against it, when the grant is initiated, before the pending consent at 6057) and reference-implementation/server/routes/as-par.ts:95-105 (a declaration failure is answered invalid\_authorization\_details); the declaration is the server's connector manifest, not per-owner state). A verdict here shows whether the server refuses a declaration-dependent request in public. (source: Declaration acceptance)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 6.11-14 · Core line 1200 · AS-27b/authorization-family-typed-time-bounds@6.11-14  
  Core: The authorization server MUST reject selection requests that specify \`time\_range\` on a stream without that field.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2, 3, 5, 7 (of 8), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 5.3-7 · Core line 792 · 5.3-7/authorization-family-unsupported-selection-parameter  
  Core: The AS MUST reject grants that request \`time\_range\` on a stream without a \`consent\_time\_field\`, or that request an unsupported selection parameter.  
  Reason (developer acts): Source declaration control for a stream whose selection supports only fields  
  Reason code: control:controls.declareFieldsOnlySelection  
  Next step: Bind the adapter member controls.declareFieldsOnlySelection and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-27f · Core line 2543 · AS-27f/authorization-family-time-constraint-type-follows-field-format@AS-27f  
  Core: Sets \`time\_constraint.type\` from the field's format in the retained declaration.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-27e · Core line 2543 · AS-27f/authorization-family-time-constraint-type-follows-field-format@AS-27e  
  Core: Never converts or rounds a bound.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 7-1402-4 · Core line 1402 · AS-27f/authorization-family-time-constraint-type-follows-field-format@7-1402-4  
  Core: Frozen \`{ field, type, since?, until? }\` resolved from the retained declaration.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 7-1402-5 · Core line 1402 · AS-27f/authorization-family-time-constraint-type-follows-field-format@7-1402-5  
  Core: \`field\` and \`type\` are required and at least one bound is present.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 7-1402-6 · Core line 1402 · AS-27f/authorization-family-time-constraint-type-follows-field-format@7-1402-6  
  Core: \`type\` is \`date\` or \`date-time\`; the AS sets it at issuance from the field's format in the retained declaration.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 7-1402-7 · Core line 1402 · AS-27f/authorization-family-time-constraint-type-follows-field-format@7-1402-7  
  Core: Each bound has that type.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.R1202-5 · Core line 1202 · AS-27f/authorization-family-time-constraint-type-follows-field-format@6.R1202-5  
  Core: The AS MUST NOT convert or round a bound.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.R1262-4 · Core line 1262 · AS-27f/authorization-family-time-constraint-type-follows-field-format@6.R1262-4  
  Core: The AS MUST NOT convert or round a bound.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
CASE FAIL (record: ERROR) · AS-33 · Core line 2549 · AS-33/authorization-family-detail-metadata@AS-33  
  Core: Advertises \`https://pdpp.dev/data-access\` and \`https://pdpp.dev/grant-lifecycle\` in \`authorization\_details\_types\_supported\` and rejects unknown detail types, and a detail that carries a member it does not define.  
  Detail: The advertised Core types or the corresponding request validation did not match.  
  Evidence: The advertised Core types or the corresponding request validation did not match. (source: RFC 8414 metadata and authorization requests)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 8.4-1 · Core line 2022 · AS-33/authorization-family-detail-metadata@8.4-1  
  Core: An AS MUST advertise \`https://pdpp.dev/data-access\` in \`authorization\_details\_types\_supported\` in its OAuth authorization-server metadata.  
  Detail: The metadata does not advertise the data-access type in authorization\_details\_types\_supported.  
  Evidence: The metadata does not advertise the data-access type in authorization\_details\_types\_supported. (source: RFC 8414 metadata)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 7.22-1 · Core line 1804 · AS-33/authorization-family-detail-metadata@7.22-1  
  Core: Every AS MUST support this type and advertise it in \`authorization\_details\_types\_supported\`.  
  Detail: The grant-lifecycle type was not advertised, or a recovery request of that type was refused.  
  Evidence: The grant-lifecycle type was not advertised, or a recovery request of that type was refused. (source: RFC 8414 metadata and authorization requests)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 6.9-7 · Core line 1166 · AS-33/authorization-family-detail-metadata@6.9-7  
  Core: Every AS MUST treat it as unsupported: it MUST NOT advertise it and MUST reject a request that carries it.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.9-7-mn · Core line 1166 · AS-33/authorization-family-detail-metadata@6.9-7-mn  
  Core: Every AS MUST treat it as unsupported: it MUST NOT advertise it and MUST reject a request that carries it.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
FAIL · 7-1692-0 · Core line 1692 · AS-33/authorization-family-detail-metadata@7-1692-0  
  Core: Discovery. In the OAuth binding, the AS MUST advertise the operation as \`pdpp\_grant\_lifecycle\_endpoint\` in its RFC 8414 metadata.  
  Detail: The metadata does not advertise pdpp\_grant\_lifecycle\_endpoint as a URL.  
  Evidence: The metadata does not advertise pdpp\_grant\_lifecycle\_endpoint as a URL. (source: RFC 8414 metadata)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
PASS · O7-2 · Core line 2704 · AS-33/authorization-family-detail-metadata@O7-2  
  Core: Discovery does not advertise the unsupported value.  
  Evidence: The metadata advertises no processing permission, so none is unsupported. (source: RFC 8414 metadata and authorization requests)  
NOT RUN · O7-1 · Core line 2704 · AS-33/authorization-family-detail-metadata@O7-1  
  Core: The AS returns \`invalid\_authorization\_details\` and issues no replacement ordinary grant.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.6-6 · Core line 1099 · 6.6-6/authorization-family-closed-detail-members@6.6-6  
  Core: The AS MUST NOT ignore the member.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.6-5 · Core line 1099 · 6.6-6/authorization-family-closed-detail-members@6.6-5  
  Core: Unknown members. As RFC 9396 Section 5 requires, the AS MUST reject a detail that carries a member that neither Core nor a profile the AS supports defines for that detail type.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.11-4 · Core line 1188 · 6.11-4/authorization-family-sole-field-wildcard  
  Core: \`\["\*"\]\` requests all permitted fields; \`\*\` MUST then be the only element.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1, 2 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.11-5 · Core line 1190 · 6.11-5/authorization-family-resource-single-instance  
  Core: The AS MUST reject a request that has \`resources\` and more than one \`instance\_ids\` entry for the stream; the OAuth/RAR binding returns RFC 9396 \`invalid\_authorization\_details\`.  
  Reason (developer acts): A valid control the target accepts: the target refused valid control 1 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · AS-7a · Core line 2520 · AS-7a/authorization-family-attributed-claims-and-requester-display@AS-7a  
  Core: Renders requester identity metadata, declaration-authored data descriptions, structured policy declarations, and client-authored claims as semantically distinct categories during consent.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-7b · Core line 2520 · AS-7a/authorization-family-attributed-claims-and-requester-display@AS-7b  
  Core: MUST attribute \`client\_claims\` to the client and MUST NOT present them as protocol-enforced terms.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-7b-mn · Core line 2520 · AS-7a/authorization-family-attributed-claims-and-requester-display@AS-7b-mn  
  Core: MUST attribute \`client\_claims\` to the client and MUST NOT present them as protocol-enforced terms.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-7c · Core line 2520 · AS-7a/authorization-family-attributed-claims-and-requester-display@AS-7c  
  Core: If \`client\_claims\` are rendered during final review, binds the normalized exact claims into the immutable final approval artifact and review revision, and preserves that binding in retained consent evidence, without adding them to the resolved grant or RS enforcement.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-7d · Core line 2520 · AS-7a/authorization-family-attributed-claims-and-requester-display@AS-7d  
  Core: Records in the issued grant's \`client.client\_display\` the exact \`policy\_uri\` and \`tos\_uri\` it presented during consent, and omits any it did not present.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1030-1 · Core line 1030 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1030-1  
  Core: If the resolved metadata contains a display name, the AS MUST display it to the user during consent.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1030-2 · Core line 1030 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1030-2  
  Core: If no display name is available, the AS MUST display \`client\_id\` as the requester identity.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1051-1 · Core line 1051 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1051-1  
  Core: The AS MUST render \`client\_claims\` content separately from protocol-enforced grant terms and MUST attribute it to the client (e.g., "\[client name\] says:").  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1051-2 · Core line 1051 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1051-2  
  Core: The AS MUST NOT render client claims in the same visual register as protocol-enforced grant terms, structured policy declarations, or declaration-authored data descriptions.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1069-1 · Core line 1069 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1069-1  
  Core: A conformant AS MUST preserve the distinction between protocol-enforced terms, structured policy declarations, declaration-authored data descriptions, and client-authored claims.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1069-2 · Core line 1069 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1069-2  
  Core: It MUST NOT flatten these categories into a single undifferentiated consent surface.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1053-2 · Core line 1053 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1053-2  
  Core: Retained consent evidence MUST preserve that binding.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-9 · Core line 1411 · AS-7a/authorization-family-attributed-claims-and-requester-display@7.2-9  
  Core: The client identity it includes MUST cover the client display metadata actually rendered on the final review surface.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1029-1 · Core line 1029 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1029-1  
  Core: The AS MUST resolve requester identity metadata from the best available source.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1034-2 · Core line 1034 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1034-2  
  Core: It MUST NOT fetch and render a client-supplied remote logo in the consent UI unless the client is verified or the asset has been proxied, cached, and approved under local policy.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1053-1 · Core line 1053 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.R1053-1  
  Core: If rendered on the final owner review surface, \`client\_claims\` MUST be normalized and bound exactly, with client attribution, into the immutable final approval artifact and review revision.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-10 · Core line 1411 · AS-7a/authorization-family-attributed-claims-and-requester-display@7.2-10  
  Core: If \`client\_claims\` are rendered during final review, the final approval artifact and review revision MUST also bind the normalized exact claims with client attribution.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1379-5 · Core line 1379 · AS-7a/authorization-family-attributed-claims-and-requester-display@7-1379-5  
  Core: \`client\_display\`, when retained, contains requester metadata presented during consent.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1379-7 · Core line 1379 · AS-7a/authorization-family-attributed-claims-and-requester-display@7-1379-7  
  Core: A displayed \`policy\_uri\` or \`tos\_uri\` is retained as its exact URI target.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-34a · Core line 2550 · AS-34a/authorization-family-localized-display-binding@AS-34a  
  Core: Chooses one version of each language-map display value it renders by the procedure in \[Display language\](\#display-language).  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-34b · Core line 2550 · AS-34a/authorization-family-localized-display-binding@AS-34b  
  Core: Does not reject a request solely because a requested language is unsupported.  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-34c · Core line 2550 · AS-34a/authorization-family-localized-display-binding@AS-34c  
  Core: Binds the identity, exact string, and any chosen language tag of each declaration display value shown on final review into the final approval artifact, the review revision or digest, and retained consent evidence.  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-34d · Core line 2550 · AS-34a/authorization-family-localized-display-binding@AS-34d  
  Core: Records display text from an earlier consent step as Section 7 requires.  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1077-1 · Core line 1077 · AS-34a/authorization-family-localized-display-binding@6.R1077-1  
  Core: For each language map it renders (see \[Display text languages\](\#display-text-languages)), the AS MUST choose one version:  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1079-1 · Core line 1079 · AS-34a/authorization-family-localized-display-binding@6.R1079-1  
  Core: Form a language priority list. A language preference the owner set at the AS comes first, when one exists. The parseable \`ui\_locales\` tags come next, in request order. The list contains nothing else.  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1081-1 · Core line 1081 · AS-34a/authorization-family-localized-display-binding@6.R1081-1  
  Core: If no key matches, or the list is empty, use the version whose key matches \`display.default\_language\` without regard to case.  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1080-1 · Core line 1080 · AS-34a/authorization-family-localized-display-binding@6.R1080-1  
  Core: Apply the RFC 4647 Section 3.4 Lookup scheme to that list over the map's keys. Lookup shortens each tag from the end until a key matches, so \`es-MX\` matches an \`es\` key.  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-12 · Core line 1411 · AS-34a/authorization-family-localized-display-binding@7.2-12  
  Core: For a value chosen from a language map, they MUST bind the chosen language tag, not the whole map (see \[Display language\](\#display-language)).  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
CASE FAIL (record: ERROR) · AS-45 · Core line 2561 · AS-45/authorization-family-post-ending-disclosure@AS-45  
  Core: Shows in final owner review what happens to held data after the grant ends, as \[Recipient commitments and approval\](\#recipient-commitments) defines.  
  Detail: The observed review section omits post-ending data use, erasure and the applicable retention terms.  
  Evidence: The observed review section omits post-ending data use, erasure and the applicable retention terms. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1286-1 · Core line 1286 · AS-45/authorization-family-post-ending-disclosure@6.R1286-1  
  Core: Final owner review MUST also show what happens to held data after the grant ends, as \[Held data after a grant ends\](\#held-data) defines:  
  Detail: The observed review section omits what happens to held data after the grant ends.  
  Evidence: The observed review section omits what happens to held data after the grant ends. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1288-1 · Core line 1288 · AS-45/authorization-family-post-ending-disclosure@6.R1288-1  
  Core: for a grant without a processing permission, that the client may keep using the data it received for the approved purpose, unless the owner asks for deletion;  
  Detail: The observed review section omits surviving use for the approved purpose unless deletion is requested.  
  Evidence: The observed review section omits surviving use for the approved purpose unless deletion is requested. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1290-1 · Core line 1290 · AS-45/authorization-family-post-ending-disclosure@6.R1290-1  
  Core: the retention limit, or, when the grant has no \`retention\`, that there is no stated limit and the client may keep the data until it receives a deletion request;  
  Detail: The observed review section omits the stated retention limit or keeping until a deletion request when no limit is stated.  
  Evidence: The observed review section omits the stated retention limit or keeping until a deletion request when no limit is stated. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1291-1 · Core line 1291 · AS-45/authorization-family-post-ending-disclosure@6.R1291-1  
  Core: that the owner can ask for deletion at any time while the client may hold the data;  
  Detail: The observed review section omits that the owner can ask for deletion at any time.  
  Evidence: The observed review section omits that the owner can ask for deletion at any time. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1292-1 · Core line 1292 · AS-45/authorization-family-post-ending-disclosure@6.R1292-1  
  Core: that the client learns of a deletion request made at the AS only when it next obtains an answer from the AS. The client attempts one at least once a day while it runs, retrying hourly after a failed attempt and at least daily during a long outage (\[Positive assessment and reconciliation\](\#reconciliation));  
  Detail: The observed review section omits when the client learns of a deletion request and how often it tries.  
  Evidence: The observed review section omits when the client learns of a deletion request and how often it tries. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1293-1 · Core line 1293 · AS-45/authorization-family-post-ending-disclosure@6.R1293-1  
  Core: that an attempt is not an answer, and that there is no maximum delivery delay;  
  Detail: The observed review section omits that an attempt is not an answer and does not bound delivery.  
  Evidence: The observed review section omits that an attempt is not an answer and does not bound delivery. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1294-1 · Core line 1294 · AS-45/authorization-family-post-ending-disclosure@6.R1294-1  
  Core: that a client that is not running does not check, and learns of a deletion request only when it next runs and checks;  
  Detail: The observed review section omits that a client that is not running does not check.  
  Evidence: The observed review section omits that a client that is not running does not check. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1295-1 · Core line 1295 · AS-45/authorization-family-post-ending-disclosure@6.R1295-1  
  Core: that, if the AS stops answering for good, the client of a grant without a processing permission may keep and use the data for the approved purpose indefinitely when the grant states no retention limit;  
  Detail: The observed review section omits that a permanent outage allows indefinite keeping when no retention limit is set.  
  Evidence: The observed review section omits that a permanent outage allows indefinite keeping when no retention limit is set. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1297-1 · Core line 1297 · AS-45/authorization-family-post-ending-disclosure@6.R1297-1  
  Core: that a deletion covers all data the client received under the grant, its derivatives, and copies held by processors and in backups, subject to the exclusions and legal-retention exception in \[Erasure\](\#erasure);  
  Detail: The observed review section omits that deletion covers derivatives and processor and backup copies.  
  Evidence: The observed review section omits that deletion covers derivatives and processor and backup copies. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1298-1 · Core line 1298 · AS-45/authorization-family-post-ending-disclosure@6.R1298-1  
  Core: that the client's stated retention limit, if any, bounds this, and that the owner can decline a grant that states none;  
  Detail: The observed review section omits the retention limit binding the app and the owner's ability to decline a grant that states no limit.  
  Evidence: The observed review section omits the retention limit binding the app and the owner's ability to decline a grant that states no limit. (source: Captured final owner review)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 6.R1299-1 · Core line 1299 · AS-45/authorization-family-post-ending-disclosure@6.R1299-1  
  Core: that, if the client offers deletion, choosing it inside the client binds the client at once as an instruction, but is not instant physical deletion.  
  Detail: A final review omitted or misstated that deleting inside the app binds it at once as an instruction, not instant physical deletion. Final review facets shown: limited \[\]; unlimited \[\].  
  Evidence: A final review omitted or misstated that deleting inside the app binds it at once as an instruction, not instant physical deletion. Final review facets shown: limited \[\]; unlimited \[\]. (source: Final owner review for ordinary access)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 5.10-8 · Core line 946 · 5.10-8/authorization-family-inert-client-review-text  
  Core: The AS MUST render them safely under the same requirement.  
  Reason (developer acts): Classified disclosure statements: Data Connect's final review shows prose this target does not classify.  
  Reason code: control:disclosure-statements.classify  
  Next step: Bind the adapter member disclosure-statements.classify and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-52a · Core line 2568 · AS-52a/authorization-family-owner-independent-entry-points@AS-52a  
  Core: Applies \[Authorization privacy boundary\](\#authorization-privacy) to every supported authorization entry point.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-52b · Core line 2568 · AS-52a/authorization-family-owner-independent-entry-points@AS-52b  
  Core: Performs owner-independent syntax and binding checks without querying private owner availability.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-52c · Core line 2568 · AS-52a/authorization-family-owner-independent-entry-points@AS-52c  
  Core: Defers owner-dependent resolution to authenticated review.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-29 · Core line 1236 · 6.12-29/authorization-family-equivalent-refusal-transcripts@6.12-29  
  Core: For requests that differ only in protected owner state, the AS MUST use equivalent pre-authentication status, response structure, redirects, headers, and transaction-state behavior.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-31 · Core line 1236 · 6.12-29/authorization-family-equivalent-refusal-transcripts@6.12-31  
  Core: The AS MUST apply the same requirement to client-visible eligibility denials after authenticated review.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-27d · Core line 2543 · AS-27d/authorization-family-owner-declaration-failure-is-eligibility  
  Core: A failure that depends on a declaration accepted privately for the owner is an eligibility failure under \[Authorization privacy boundary\](\#authorization-privacy) and MUST NOT produce a client-visible declaration-dependent validation error.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
CASE FAIL (record: ERROR) · AS-56a · Core line 2572 · AS-56a/authorization-family-independent-recipient-disclosure@AS-56a  
  Core: States during final owner review that ordinary access confers no independent-recipient disclosure authority.  
  Detail: The observed review section omits that ordinary access confers no independent-recipient disclosure authority.  
  Evidence: The observed review section omits that ordinary access confers no independent-recipient disclosure authority. (source: Final owner review for ordinary access)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
CASE FAIL (record: ERROR) · AS-56b · Core line 2572 · AS-56a/authorization-family-independent-recipient-disclosure@AS-56b  
  Core: Distinguishes parties acting for the client.  
  Detail: The observed review section omits the distinction for processors acting on the app's behalf.  
  Evidence: The observed review section omits the distinction for processors acting on the app's behalf. (source: Final owner review for ordinary access)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
PASS · AS-56c · Core line 2572 · AS-56a/authorization-family-independent-recipient-disclosure@AS-56c  
  Core: Does not claim that this duty technically prevents onward disclosure.  
  Evidence: The review does not claim that the restriction technically prevents onward disclosure. (source: Final owner review for ordinary access)  
NOT RUN · AS-56d · Core line 2572 · AS-56a/authorization-family-independent-recipient-disclosure@AS-56d  
  Core: Applies the closed processing-permission rules without substitution or fallback.  
  Reason (developer acts): An accepted ordinary control, to tie the refusal of the independent-recipient permission request to the permission. A valid control the target accepts: the target refused valid control 1, 2 (of 2), so a refusal of the invalid requests cannot be attributed to what makes them invalid  
  Reason code: product-answered:request  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · AS-57a · Core line 2573 · AS-57a/authorization-family-matched-private-selection-variants@AS-57a  
  Core: Passes a differential authorization-privacy case that varies private declaration acceptance, temporal capability, and view availability against a matched owner refusal.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-57b · Core line 2573 · AS-57a/authorization-family-matched-private-selection-variants@AS-57b  
  Core: The client-visible result, the callback, and any transaction-status channel are equivalent across the variants, and no unapproved diagnostic reaches the client.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1032-1 · Core line 1032 · 6.R1032-1/authorization-family-trust-signal-and-logo-rendering@6.R1032-1  
  Core: If the server has a positive trust signal for the client (e.g., verified domain control, trust registry membership), it MUST render that status distinctly (e.g., a "verified" badge).  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1034-1 · Core line 1034 · 6.R1032-1/authorization-family-trust-signal-and-logo-rendering@6.R1034-1  
  Core: The AS MUST treat \`logo\_uri\` as untrusted content until it has been accepted under local policy.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1033-1-m · Core line 1033 · 6.R1032-1/authorization-family-trust-signal-and-logo-rendering@6.R1033-1-m  
  Core: The AS MAY treat verified domain control as a positive trust signal under obligation 4, and when it does it MUST name the verified domain rather than assert an unqualified verification (for example "Verified domain: example.com", not "Verified app").  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1033-2 · Core line 1033 · 6.R1032-1/authorization-family-trust-signal-and-logo-rendering@6.R1033-2  
  Core: It is not an assertion about the client's conduct, its data practices, or any review by the AS operator, and the AS MUST NOT present it as one.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-16 · Core line 1411 · 7.2-16/authorization-family-claims-and-bound-display-text-stay-outside-the-grant  
  Core: \`client\_claims\` and bound display text MUST remain outside the resolved grant and RS enforcement.  
  Reason (developer acts): Classified disclosure statements: Data Connect's final review shows prose this target does not classify.  
  Reason code: control:disclosure-statements.classify  
  Next step: Bind the adapter member disclosure-statements.classify and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-4 · Core line 1417 · 7.3-4/authorization-family-issued-result-carries-every-listed-term  
  Core: The result MUST include source provenance, declaration revision, resolved streams, instance handles, fields, the frozen required-field subsets, resource and time constraints, recipient commitments, access mode, and processing permissions and grant expiry when present.  
  Reason (developer acts): A supported processing permission that the AS advertises and its owner review can approve, to request one and read it in the issued result  
  Reason code: control:processingPermission  
  Next step: Bind the adapter member processingPermission and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P3-1 · Core line 2669 · P3-1/authorization-family-prefinal-narrowing-disposition-effects  
  Core: Before the final step, the AS states the effect of each disposition.  
  Reason (developer acts): Owner narrowing and disposition surface  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-3a · Core line 2516 · AS-3a/authorization-family-complete-grant-and-protected-delivery@AS-3a  
  Core: For Core \`data-access\` details, issues grants that conform to the grant schema defined in Section 7 (normative field tables).  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-3b · Core line 2516 · AS-3a/authorization-family-complete-grant-and-protected-delivery@AS-3b  
  Core: The AS generates \`grant\_id\` and \`issued\_at\`; it resolves other grant fields from authenticated identities, the selection request, the accepted source declaration, eligible instance handles, user approval, AS policy, or AS-resolved client metadata.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-2 · Core line 1405 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7.2-2  
  Core: The AS MUST include \`required\_fields\` in every StreamGrant, including when its value is an empty array.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-7 · Core line 1192 · AS-3a/authorization-family-complete-grant-and-protected-delivery@6.11-7  
  Core: The AS MUST include that set in the resolved \`fields\` allowlist.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-8 · Core line 1192 · AS-3a/authorization-family-complete-grant-and-protected-delivery@6.11-8  
  Core: The AS MUST record that set as \`required\_fields\` in the issued StreamGrant.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-13 · Core line 1198 · AS-3a/authorization-family-complete-grant-and-protected-delivery@6.11-13  
  Core: The resolved selection MUST contain at least one field for each retained stream.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1399-4 · Core line 1399 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1399-4  
  Core: Unique non-empty resolved field allowlist, authoritative for RS enforcement.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1384-4 · Core line 1384 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1384-4  
  Core: \`single\_use\` or \`continuous\`.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1378-4 · Core line 1378 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1378-4  
  Core: Exactly \`{ id }\`.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1379-4 · Core line 1379 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1379-4  
  Core: Exactly \`{ client\_id }\` or \`{ client\_id, client\_display }\`.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1379-5 · Core line 1379 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1379-5  
  Core: \`client\_display\`, when retained, contains requester metadata presented during consent.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1379-7 · Core line 1379 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1379-7  
  Core: A displayed \`policy\_uri\` or \`tos\_uri\` is retained as its exact URI target.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1380-4 · Core line 1380 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1380-4  
  Core: Exact \`{ kind, id }\` retained from the accepted SourceDeclaration.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1385-5 · Core line 1385 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1385-5  
  Core: Present only when non-empty; absent means none.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1386-5 · Core line 1386 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1386-5  
  Core: Always expanded; no wildcards.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1390-4 · Core line 1390 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1390-4  
  Core: Present only when representatives approved on the subject's behalf.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1391-7 · Core line 1391 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1391-7  
  Core: A processing permission is carried only in \`processing\_permissions\`, never in \`extensions\`.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1397-5 · Core line 1397 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1397-5  
  Core: Always concrete; no wildcards in issued grants.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1398-4 · Core line 1398 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1398-4  
  Core: Unique non-empty opaque instance handles.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1399-6 · Core line 1399 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1399-6  
  Core: Top-level field names only.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1375-5 · Core line 1375 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1375-5  
  Core: This contract requires exactly \`0.1.0\`.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1383-5 · Core line 1383 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1383-5  
  Core: Present whenever \`purpose\_code\` is outside Appendix A.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1385-4 · Core line 1385 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1385-4  
  Core: The exact set of processing permissions the owner approved, as unique absolute URIs.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1389-5 · Core line 1389 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1389-5  
  Core: Required when \`processing\_permissions\` includes \`https://pdpp.dev/processing/ai\_training\`.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1391-6 · Core line 1391 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1391-6  
  Core: An extension cannot widen what the grant authorizes or weaken Core semantics.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-4 · Core line 2517 · AS-4/authorization-family-expanded-wildcard-and-preset  
  Core: Expands wildcards and selection presets into explicit stream names, fields, per-stream instance handles, resources, and frozen time constraints before issuing the grant.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-11a · Core line 2524 · AS-11a/authorization-family-canonical-resource-keys@AS-11a  
  Core: Validates stream/field/view/resource-id shape at grant issuance.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-11b · Core line 2524 · AS-11a/authorization-family-canonical-resource-keys@AS-11b  
  Core: Rejects \`resources\` on a stream with more than one instance.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-11c · Core line 2524 · AS-11a/authorization-family-canonical-resource-keys@AS-11c  
  Core: Rejects \`resources\` entries that are not canonical under Section 4 and does not percent-decode JSON \`resources\` values.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.6-7a · Core line 402 · AS-11a/authorization-family-canonical-resource-keys@4.6-7a  
  Core: Within JSON, \`resources\[\]\` entries and response record \`id\` values carry the canonical key string without percent-encoding, and the AS and RS MUST NOT percent-decode them.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1403-4 · Core line 1403 · AS-11a/authorization-family-canonical-resource-keys@7-1403-4  
  Core: Authorized record IDs in canonical key string encoding.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1403-5 · Core line 1403 · AS-11a/authorization-family-canonical-resource-keys@7-1403-5  
  Core: Present only when \`instance\_ids\` has exactly one handle.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-13a · Core line 2526 · AS-13a/authorization-family-resolved-views-and-frozen-sort@AS-13a  
  Core: Resolves view names to field lists at issuance time; stores resolved \`fields\` and \`required\_fields\` in the \`StreamGrant\`.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-13b · Core line 2526 · AS-13a/authorization-family-resolved-views-and-frozen-sort@AS-13b  
  Core: Freezes \`cursor\_field\` as \`sort\_field\` when its format is \`date\` or \`date-time\` and the grant includes it; otherwise omits \`sort\_field\`.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.3-4 · Core line 789 · AS-13a/authorization-family-resolved-views-and-frozen-sort@5.3-4  
  Core: For client reads, the AS MUST freeze it as \`sort\_field\` when its schema format is \`date\` or \`date-time\` and the grant includes it.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1401-4 · Core line 1401 · AS-13a/authorization-family-resolved-views-and-frozen-sort@7-1401-4  
  Core: The declared \`cursor\_field\` when its schema format is \`date\` or \`date-time\` and \`fields\` includes it; otherwise absent.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1399-5 · Core line 1399 · AS-13a/authorization-family-resolved-views-and-frozen-sort@7-1399-5  
  Core: Includes every \`required\_fields\` entry.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1400-4 · Core line 1400 · AS-13a/authorization-family-resolved-views-and-frozen-sort@7-1400-4  
  Core: Unique top-level field names forming the schema-required consent floor frozen from the retained declaration.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1400-5 · Core line 1400 · AS-13a/authorization-family-resolved-views-and-frozen-sort@7-1400-5  
  Core: Every entry is also in \`fields\`.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-7 · Core line 1192 · AS-13a/authorization-family-resolved-views-and-frozen-sort@6.11-7  
  Core: The AS MUST include that set in the resolved \`fields\` allowlist.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-8 · Core line 1192 · AS-13a/authorization-family-resolved-views-and-frozen-sort@6.11-8  
  Core: The AS MUST record that set as \`required\_fields\` in the issued StreamGrant.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-13 · Core line 1198 · AS-13a/authorization-family-resolved-views-and-frozen-sort@6.11-13  
  Core: The resolved selection MUST contain at least one field for each retained stream.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-9 · Core line 2008 · AS-13a/authorization-family-resolved-views-and-frozen-sort@8.3-9  
  Core: For a Core client token, the AS MUST include each stream's \`required\_fields\` in the grant within \`authorization\_details\`.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-2 · Core line 1405 · AS-13a/authorization-family-resolved-views-and-frozen-sort@7.2-2  
  Core: The AS MUST include \`required\_fields\` in every StreamGrant, including when its value is an empty array.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-15a · Core line 2528 · AS-15a/authorization-family-exact-review-and-stale-approval@AS-15a  
  Core: For Core \`data-access\` details, resolves omitted instance IDs before the final approval surface.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-15b · Core line 2528 · AS-15a/authorization-family-exact-review-and-stale-approval@AS-15b  
  Core: Binds exact resolved instances and all final decision fields to an immutable review revision or digest.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-15c · Core line 2530 · AS-15a/authorization-family-exact-review-and-stale-approval@AS-15c  
  Core: Rejects stale approval if eligibility or the reviewed revision changes before approval.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.16-11 · Core line 1282 · AS-15a/authorization-family-exact-review-and-stale-approval@6.16-11  
  Core: If retention is specified, the AS MUST include it in final owner review.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.16-21 · Core line 1282 · AS-15a/authorization-family-exact-review-and-stale-approval@6.16-21  
  Core: If grant expiry is specified, the AS MUST include it in final owner review.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 7.2-6 · Core line 1411 · AS-15a/authorization-family-exact-review-and-stale-approval@7.2-6  
  Core: Before the final approval surface is shown, the AS MUST resolve omitted \`instance\_ids\` to exact eligible instance handles or require an explicit owner choice.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 7.2-8 · Core line 1411 · AS-15a/authorization-family-exact-review-and-stale-approval@7.2-8  
  Core: For purpose, it MUST include the exact \`purpose\_code\` and any \`purpose\_description\`.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 7.2-15 · Core line 1411 · AS-15a/authorization-family-exact-review-and-stale-approval@7.2-15  
  Core: The approval mutation MUST bind to an immutable review revision or digest over the authorization decision fields and the bound display text.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 7.2-17 · Core line 1411 · AS-15a/authorization-family-exact-review-and-stale-approval@7.2-17  
  Core: If instance eligibility or the reviewed revision becomes stale before approval, the AS MUST reject approval and require a new review.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-16a · Core line 2532 · AS-16a/authorization-family-retained-declaration-through-issuance@AS-16a  
  Core: Retains one exact SourceDeclaration snapshot through request validation, consent display, narrowing, issuance, and consent evidence.  
  Reason (developer acts): Install the next synthetic declaration  
  Reason code: control:controls.publishNextDeclaration  
  Next step: Bind the adapter member controls.publishNextDeclaration and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-16b · Core line 2532 · AS-16a/authorization-family-retained-declaration-through-issuance@AS-16b  
  Core: A later current declaration never substitutes for it.  
  Reason (developer acts): Install the next synthetic declaration  
  Reason code: control:controls.publishNextDeclaration  
  Next step: Bind the adapter member controls.publishNextDeclaration and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1381-4 · Core line 1381 · AS-16a/authorization-family-retained-declaration-through-issuance@7-1381-4  
  Core: \`{ version }\` records the opaque revision of the exact declaration snapshot used for consent and issuance.  
  Reason (developer acts): Install the next synthetic declaration  
  Reason code: control:controls.publishNextDeclaration  
  Next step: Bind the adapter member controls.publishNextDeclaration and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-24a · Core line 2540 · AS-24a/authorization-family-independent-grant-identities@AS-24a  
  Core: For Core \`data-access\` details, lets the owner approve or decline each detail of a request on its own.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-24b · Core line 2540 · AS-24a/authorization-family-independent-grant-identities@AS-24b  
  Core: Issues one grant for each approved, resolved detail, covering one subject, one source, and one purpose, with its own lifecycle.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-24c · Core line 2540 · AS-24a/authorization-family-independent-grant-identities@AS-24c  
  Core: Identifies grants by \`grant\_id\` and does not treat subject, source, and purpose as a grant key.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1376-4 · Core line 1376 · AS-24a/authorization-family-independent-grant-identities@7-1376-4  
  Core: Unique identifier.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-28a · Core line 2544 · AS-28a/authorization-family-reviewed-time-meaning-and-bounds@AS-28a  
  Core: For each time-bounded stream, renders the exact bounds with their inclusive and exclusive meaning and the declared meaning of the field.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-28b · Core line 2544 · AS-28a/authorization-family-reviewed-time-meaning-and-bounds@AS-28b  
  Core: Shows a relative label only when it has verified it for those bounds.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-28c · Core line 2544 · AS-28a/authorization-family-reviewed-time-meaning-and-bounds@AS-28c  
  Core: Discloses that matched records can contain data from outside the bounds when the stream declares \`consent\_time\_content\_may\_exceed: true\`.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-28d · Core line 2544 · AS-28a/authorization-family-reviewed-time-meaning-and-bounds@AS-28d  
  Core: For a \`continuous\` grant, discloses that the client can see records leave the window.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 5.R879-1 · Core line 879 · 5.R879-1/authorization-family-consent-time-meaning-rendered  
  Core: Rendering: The \`consent\_time\_field\` MUST be rendered in human-readable consent UX, with the declared meaning of the field.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-29a · Core line 2545 · AS-29a/authorization-family-pairwise-identifiers@AS-29a  
  Core: Gives each client pairwise identifiers: \`subject.id\`, \`grantors\[\].id\`, instance handles, and any ID Token \`sub\` differ between clients for the same subject, grantor, or instance.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-29b · Core line 2545 · AS-29a/authorization-family-pairwise-identifiers@AS-29b  
  Core: They stay the same for one client, are never reassigned, and cannot be reversed by a client.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-29c · Core line 2545 · AS-29a/authorization-family-pairwise-identifiers@AS-29c  
  Core: Sets ID Token \`sub\` to the authenticated person's identifier, which is a grantor's identifier when a representative authenticates.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-29d · Core line 2545 · AS-29a/authorization-family-pairwise-identifiers@AS-29d  
  Core: Uses a globally resolvable \`subject.id\` only when the owner explicitly chooses to disclose it to that client, and binds that identifier and the client into the final approval artifact and retained consent evidence.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-29e · Core line 2545 · AS-29a/authorization-family-pairwise-identifiers@AS-29e  
  Core: Returns an internal subject identifier and \`pdpp\_instance\_bindings\` only to the RS.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1378-6 · Core line 1378 · AS-29a/authorization-family-pairwise-identifiers@7-1378-6  
  Core: It is the subject's pairwise identifier for the grant's client (see \[Pairwise identifiers\](\#pairwise-identifiers)).  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.4-1 · Core line 1429 · AS-29a/authorization-family-pairwise-identifiers@7.4-1  
  Core: The AS MUST give different clients different identifiers for the same subject, grantor, or instance.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.4-2 · Core line 1429 · AS-29a/authorization-family-pairwise-identifiers@7.4-2  
  Core: It MUST give one client the same identifier for that subject, grantor, or instance in every grant and response, and MUST NOT reassign the identifier to another subject, grantor, or instance.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.4-2b · Core line 1429 · AS-29a/authorization-family-pairwise-identifiers@7.4-2b  
  Core: It MUST give one client the same identifier for that subject, grantor, or instance in every grant and response, and MUST NOT reassign the identifier to another subject, grantor, or instance.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1398-5 · Core line 1398 · AS-29a/authorization-family-pairwise-identifiers@7-1398-5  
  Core: A handle is scoped to issuer, subject, and client, is unique across sources, names the same instance in every stream of its source, and is pairwise (see \[Pairwise identifiers\](\#pairwise-identifiers)).  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1390-4 · Core line 1390 · AS-29a/authorization-family-pairwise-identifiers@7-1390-4  
  Core: Present only when representatives approved on the subject's behalf.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1390-10 · Core line 1390 · AS-29a/authorization-family-pairwise-identifiers@7-1390-10  
  Core: Like \`subject.id\`, it is pairwise for the grant's client (see \[Pairwise identifiers\](\#pairwise-identifiers)).  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-30a · Core line 2546 · AS-30a/authorization-family-field-and-time-minima@AS-30a  
  Core: Resolves each request as \[Request resolution\](\#request-resolution) defines before final approval.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-30b · Core line 2546 · AS-30a/authorization-family-field-and-time-minima@AS-30b  
  Core: Treats requested instances, resources, time bounds, and the field ceiling as upper limits, never narrows below schema-required fields, and adds nothing to compensate for a refused selection.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-30c · Core line 2546 · AS-30a/authorization-family-field-and-time-minima@AS-30c  
  Core: Checks required streams and each retained stream's \`minimum\` before issuing a grant or client token.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.11-1a · Core line 1183 · AS-30a/authorization-family-field-and-time-minima@6.11-1a  
  Core: The AS MUST omit a declined optional stream from the grant and MUST retain a \`required\` stream or refuse issuance.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.11-1b · Core line 1183 · AS-30a/authorization-family-field-and-time-minima@6.11-1b  
  Core: The AS MUST omit a declined optional stream from the grant and MUST retain a \`required\` stream or refuse issuance.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.11-2 · Core line 1183 · AS-30a/authorization-family-field-and-time-minima@6.11-2  
  Core: If no stream remains, the AS MUST refuse issuance with \`access\_denied\`.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.11-9 · Core line 1192 · AS-30a/authorization-family-field-and-time-minima@6.11-9  
  Core: The AS MUST NOT derive \`required\_fields\` from \`minimum.fields\`, stream \`necessity\`, current records, or a later declaration revision.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.14-5 · Core line 1250 · AS-30a/authorization-family-field-and-time-minima@6.14-5  
  Core: It MUST retain each required stream or refuse the authorization.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 4.3-6a · Core line 286 · AS-30a/authorization-family-field-and-time-minima@4.3-6a  
  Core: If envelope disclosure is unacceptable, the AS MUST omit an optional stream or refuse issuance for a required stream.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 4.3-6b · Core line 286 · AS-30a/authorization-family-field-and-time-minima@4.3-6b  
  Core: If envelope disclosure is unacceptable, the AS MUST omit an optional stream or refuse issuance for a required stream.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.15-4 · Core line 1260 · AS-30a/authorization-family-field-and-time-minima@6.15-4  
  Core: For a retained stream, the AS MUST include every \`minimum.fields\` member in the resolved field selection.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.15-10 · Core line 1262 · AS-30a/authorization-family-field-and-time-minima@6.15-10  
  Core: It MUST resolve a retained stream to a time window containing the entire minimum window.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.15-11 · Core line 1266 · AS-30a/authorization-family-field-and-time-minima@6.15-11  
  Core: The AS MUST refuse issuance if an owner-approved required stream cannot meet its minimum.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-30d · Core line 2546 · AS-30d/authorization-family-unmet-minimum-is-access-denied@AS-30d  
  Core: Reports an unmet minimum on a required stream as \`access\_denied\` and a malformed \`minimum\` as \`invalid\_authorization\_details\`.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · 6.15-12 · Core line 1266 · AS-30d/authorization-family-unmet-minimum-is-access-denied@6.15-12  
  Core: The OAuth binding MUST report this refusal as \`access\_denied\`.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-31a · Core line 2547 · AS-31a/authorization-family-request-commitments-and-retention-shape@AS-31a  
  Core: Resolves purpose and retention only from the current request or recipient-authorized standing terms, and retains the evidence identifying those terms with the consent evidence.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-31c · Core line 2547 · AS-31a/authorization-family-request-commitments-and-retention-shape@AS-31c  
  Core: Discloses during owner review that envelope identifiers are part of every disclosed record.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-9 · Core line 1282 · AS-31a/authorization-family-request-commitments-and-retention-shape@6.16-9  
  Core: The AS MUST include the resolved purpose in final owner review.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-10 · Core line 1282 · AS-31a/authorization-family-request-commitments-and-retention-shape@6.16-10  
  Core: It MUST include that purpose in the grant.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-11 · Core line 1282 · AS-31a/authorization-family-request-commitments-and-retention-shape@6.16-11  
  Core: If retention is specified, the AS MUST include it in final owner review.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-12 · Core line 1282 · AS-31a/authorization-family-request-commitments-and-retention-shape@6.16-12  
  Core: It MUST include that retention in the grant.  
  Reason (developer acts): The decoded Core grant issued with this token. See AS-32/token-response-carries-granted-authorization-details.  
  Reason code: fixture:issued-grant-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
FAIL · 7.24-3 · Core line 1847 · 7.24-3/authorization-family-retention-duration-is-whole-days@7.24-3  
  Core: The AS MUST reject any other form, including months, years, weeks, and time components, with \`invalid\_authorization\_details\` in the OAuth/RAR binding.  
  Detail: The AS accepted invalid request 1, 2, 3, 4, 5, 6, 7, 8, 9 (of 10) instead of refusing it: invalid request 1: the terminal answer issued a correlated authorization code; invalid request 2: the terminal answer issued a correlated authorization code; invalid request 3: the terminal answer issued a correlated authorization code; invalid request 4: the terminal answer issued a correlated authorization code; invalid request 5: the terminal answer issued a correlated authorization code; invalid request 6: the terminal answer issued a correlated authorization code; invalid request 7: the terminal answer issued a correlated authorization code; invalid request 8: the terminal answer issued a correlated authorization code; invalid request 9: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 1, 2, 3, 4, 5, 6, 7, 8, 9 (of 10) instead of refusing it: invalid request 1: the terminal answer issued a correlated authorization code; invalid request 2: the terminal answer issued a correlated authorization code; invalid request 3: the terminal answer issued a correlated authorization code; invalid request 4: the terminal answer issued a correlated authorization code; invalid request 5: the terminal answer issued a correlated authorization code; invalid request 6: the terminal answer issued a correlated authorization code; invalid request 7: the terminal answer issued a correlated authorization code; invalid request 8: the terminal answer issued a correlated authorization code; invalid request 9: the terminal answer issued a correlated authorization code. (source: OAuth authorization requests for a P7D control and durations in other forms)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
FAIL · 7.24-2 · Core line 1847 · 7.24-3/authorization-family-retention-duration-is-whole-days@7.24-2  
  Core: In v0.1, \`max\_duration\` MUST have the form \`PnD\`, where n is a positive whole number of days, such as \`P90D\`.  
  Detail: The AS accepted invalid request 1, 2, 3, 4, 5, 6, 7, 8, 9 (of 10) instead of refusing it: invalid request 1: the terminal answer issued a correlated authorization code; invalid request 2: the terminal answer issued a correlated authorization code; invalid request 3: the terminal answer issued a correlated authorization code; invalid request 4: the terminal answer issued a correlated authorization code; invalid request 5: the terminal answer issued a correlated authorization code; invalid request 6: the terminal answer issued a correlated authorization code; invalid request 7: the terminal answer issued a correlated authorization code; invalid request 8: the terminal answer issued a correlated authorization code; invalid request 9: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 1, 2, 3, 4, 5, 6, 7, 8, 9 (of 10) instead of refusing it: invalid request 1: the terminal answer issued a correlated authorization code; invalid request 2: the terminal answer issued a correlated authorization code; invalid request 3: the terminal answer issued a correlated authorization code; invalid request 4: the terminal answer issued a correlated authorization code; invalid request 5: the terminal answer issued a correlated authorization code; invalid request 6: the terminal answer issued a correlated authorization code; invalid request 7: the terminal answer issued a correlated authorization code; invalid request 8: the terminal answer issued a correlated authorization code; invalid request 9: the terminal answer issued a correlated authorization code. (source: OAuth authorization requests for a P7D control and durations in other forms)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
CASE FAIL (record: ERROR) · AS-31b · Core line 2547 · 7.24-3/authorization-family-retention-duration-is-whole-days@AS-31b  
  Core: Rejects a \`retention.max\_duration\` that is not in the form \`PnD\`.  
  Detail: The AS accepted invalid request 1, 2, 3, 4, 5, 6, 7, 8, 9 (of 10) instead of refusing it: invalid request 1: the terminal answer issued a correlated authorization code; invalid request 2: the terminal answer issued a correlated authorization code; invalid request 3: the terminal answer issued a correlated authorization code; invalid request 4: the terminal answer issued a correlated authorization code; invalid request 5: the terminal answer issued a correlated authorization code; invalid request 6: the terminal answer issued a correlated authorization code; invalid request 7: the terminal answer issued a correlated authorization code; invalid request 8: the terminal answer issued a correlated authorization code; invalid request 9: the terminal answer issued a correlated authorization code.  
  Evidence: The AS accepted invalid request 1, 2, 3, 4, 5, 6, 7, 8, 9 (of 10) instead of refusing it: invalid request 1: the terminal answer issued a correlated authorization code; invalid request 2: the terminal answer issued a correlated authorization code; invalid request 3: the terminal answer issued a correlated authorization code; invalid request 4: the terminal answer issued a correlated authorization code; invalid request 5: the terminal answer issued a correlated authorization code; invalid request 6: the terminal answer issued a correlated authorization code; invalid request 7: the terminal answer issued a correlated authorization code; invalid request 8: the terminal answer issued a correlated authorization code; invalid request 9: the terminal answer issued a correlated authorization code. (source: OAuth authorization requests for a P7D control and durations in other forms)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 302; non-callback redirect; no decoded JSON object (source: OAuth authorization endpoint (GET))  
  Evidence: HTTP 302; registered callback; callback code present; callback error absent (source: Authenticated owner decision response)  
  Evidence: HTTP 400; Location absent; decoded JSON object; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth pushed authorization request endpoint (POST))  
  Evidence: HTTP 400; Location absent; decoded JSON object; body error classified as invalid\_authorization\_details; body error code invalid\_authorization\_details; access\_token absent; refresh\_token absent; id\_token absent; code absent; error present; request\_uri absent (source: OAuth authorization endpoint (GET))  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
NOT RUN · 7.15-10 · Core line 1576 · 7.15-10/authorization-family-owner-ending-disposition-choice  
  Core: On an interactive surface, the AS MUST present \`keep\` and \`delete\` before the final step, with neither preselected.  
  Reason (developer acts): Interactive owner ending review  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.12-2 · Core line 1530 · 7.12-2/authorization-family-narrowing-explains-delete  
  Core: On that surface the AS MUST state that \`delete\` makes the client delete its copy from the old grant, subject to the exclusions in \[Erasure\](\#erasure).  
  Reason (developer acts): Owner-facing narrowing review  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.12-3 · Core line 1530 · 7.12-3/authorization-family-narrowing-explains-keep  
  Core: It MUST state that \`keep\` leaves the client's existing copy usable under the old grant's surviving-use terms, including data that the new grant does not cover.  
  Reason (developer acts): Owner-facing narrowing review  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-46a · Core line 2562 · AS-46a/authorization-family-narrowing-by-revoke-and-reissue@AS-46a  
  Core: On security revocation, shows the owner the ending and its reason and offers the disposition.  
  Reason (developer acts): Owner narrowing and disposition surface  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-46b · Core line 2562 · AS-46a/authorization-family-narrowing-by-revoke-and-reissue@AS-46b  
  Core: Before decommission, offers a disposition for every grant whose held data may remain, shows the stage of each disposition, and warns about each \`delete\` that no client has received.  
  Reason (developer acts): Owner narrowing and disposition surface  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-46c · Core line 2562 · AS-46a/authorization-family-narrowing-by-revoke-and-reissue@AS-46c  
  Core: In a narrowing flow, states the effect of each disposition as \[Grant narrowing\](\#grant-narrowing) defines.  
  Reason (developer acts): Owner narrowing and disposition surface  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-46d · Core line 2562 · AS-46a/authorization-family-narrowing-by-revoke-and-reissue@AS-46d  
  Core: Lets the owner request erasure for an ended grant while its held data may remain.  
  Reason (developer acts): Owner narrowing and disposition surface  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-51a · Core line 2567 · AS-51a/authorization-family-required-fields-in-review-and-results@AS-51a  
  Core: Freezes each stream's schema-required consent floor from the retained declaration into \`required\_fields\` before issuance.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-51b · Core line 2567 · AS-51a/authorization-family-required-fields-in-review-and-results@AS-51b  
  Core: Includes the set in reviewed decision evidence, the client-visible grant, and the grant returned through introspection.  
  Reason (developer acts): This assertion needs that request to succeed.  
  Reason code: blocked-by:AS-1  
  Next step: Settle AS-1 first, then rerun this case.  
  Observed violation of AS-1: The product refused the valid request with HTTP 400 invalid\_authorization\_details.  
  Violation evidence: The suite used a valid request at the public stage (translation: direct). (source: authorization-request)  
  Violation evidence: The product answered HTTP 400 invalid\_authorization\_details (refused-public). (source: authorization-request)  
NOT RUN · AS-51c · Core line 2567 · AS-51c/authorization-family-empty-required-floor-is-explicit@AS-51c  
  Core: Includes an empty array for an empty floor.  
  Reason (developer acts): Source declaration control for a stream whose schema requires no field  
  Reason code: control:controls.declareEmptyRequiredFloor  
  Next step: Bind the adapter member controls.declareEmptyRequiredFloor and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1400-6 · Core line 1400 · AS-51c/authorization-family-empty-required-floor-is-explicit@7-1400-6  
  Core: An empty array represents an empty floor.  
  Reason (developer acts): Source declaration control for a stream whose schema requires no field  
  Reason code: control:controls.declareEmptyRequiredFloor  
  Next step: Bind the adapter member controls.declareEmptyRequiredFloor and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-51d · Core line 2567 · AS-51d/authorization-family-frozen-floor-survives-declaration-revision  
  Core: Keeps the set unchanged for the life of that grant.  
  Reason (developer acts): Install the next synthetic declaration  
  Reason code: control:controls.publishNextDeclaration  
  Next step: Bind the adapter member controls.publishNextDeclaration and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-53a · Core line 2569 · AS-53a/authorization-family-omission-and-required-ineligibility@AS-53a  
  Core: Keeps optional ineligible streams unapproved.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-53b · Core line 2569 · AS-53a/authorization-family-omission-and-required-ineligibility@AS-53b  
  Core: Refuses required ineligible streams and unmet required authorization minima with \`access\_denied\`.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-53c · Core line 2569 · AS-53a/authorization-family-omission-and-required-ineligibility@AS-53c  
  Core: Preserves \`invalid\_authorization\_details\` for malformed or unsupported details and any error defined for a specific authorization-details type.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-30e · Core line 2546 · AS-53a/authorization-family-omission-and-required-ineligibility@AS-30e  
  Core: Reports an unmet minimum on a required stream as \`access\_denied\` and a malformed \`minimum\` as \`invalid\_authorization\_details\`.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-13 · Core line 1411 · 7.2-13/authorization-family-earlier-consent-text-retained  
  Core: Declaration display text shown on an earlier consent step that affected an owner choice MUST be recorded in the same way in retained consent evidence, or shown again on final review and bound there.  
  Reason (developer acts): Owner stream and field choices on a single authorization request: Data Connect's consent review takes them only on batch approvals.  
  Reason code: control:owner-review.stream-choices  
  Next step: Bind the adapter member owner-review.stream-choices and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-12 · Core line 2525 · AS-12/authorization-family-declared-view-field-membership  
  Core: MUST NOT define a view including fields absent from the retained SourceDeclaration schema.  
  Reason (developer acts): Operator declaration admission control  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-21a · Core line 2537 · AS-21a/authorization-family-invalid-persisted-state-fails-closed@AS-21a  
  Core: Rejects unsupported persisted authorization state before introspection or request handling.  
  Reason (developer acts): Isolated persisted authorization state loader  
  Reason code: control:controls.loadAuthorizationState  
  Next step: Bind the adapter member controls.loadAuthorizationState and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-21b · Core line 2537 · AS-21a/authorization-family-invalid-persisted-state-fails-closed@AS-21b  
  Core: Does not reconstruct missing facts from current configuration and requires fresh consent when no migration applies.  
  Reason (developer acts): Isolated persisted authorization state loader  
  Reason code: control:controls.loadAuthorizationState  
  Next step: Bind the adapter member controls.loadAuthorizationState and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1477-0 · Core line 1477 · AS-21a/authorization-family-invalid-persisted-state-fails-closed@7-1477-0  
  Core: The current persisted-authorization-state reader MUST reject any persisted authorization state whose version or shape it cannot validate against a supported contract before its caller continues introspection or route handling.  
  Reason (developer acts): Isolated persisted authorization state loader  
  Reason code: control:controls.loadAuthorizationState  
  Next step: Bind the adapter member controls.loadAuthorizationState and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1477-1 · Core line 1477 · AS-21a/authorization-family-invalid-persisted-state-fails-closed@7-1477-1  
  Core: The reader MUST NOT reconstruct missing authorization or binding facts from current configuration.  
  Reason (developer acts): Isolated persisted authorization state loader  
  Reason code: control:controls.loadAuthorizationState  
  Next step: Bind the adapter member controls.loadAuthorizationState and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1477-2 · Core line 1477 · AS-21a/authorization-family-invalid-persisted-state-fails-closed@7-1477-2  
  Core: A deployment that cannot support or explicitly migrate such state MUST require fresh consent.  
  Reason (developer acts): Isolated persisted authorization state loader  
  Reason code: control:controls.loadAuthorizationState  
  Next step: Bind the adapter member controls.loadAuthorizationState and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-22a · Core line 2538 · AS-22a/authorization-family-closed-declaration-enums-and-languages@AS-22a  
  Core: Rejects a source declaration containing an unrecognized \`source.kind\` or \`streams\[\].semantics\` value.  
  Reason (developer acts): Operator declaration admission control  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-22b · Core line 2538 · AS-22a/authorization-family-closed-declaration-enums-and-languages@AS-22b  
  Core: Rejects a language map or \`display.default\_language\` that breaks a structural or language-tag rule in \[Display text languages\](\#display-text-languages).  
  Reason (developer acts): Operator declaration admission control  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.R798-2 · Core line 798 · AS-22a/authorization-family-closed-declaration-enums-and-languages@5.R798-2  
  Core: The AS MUST meta-validate each embedded stream schema before accepting the declaration.  
  Reason (developer acts): Operator declaration admission control  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-23a · Core line 2539 · AS-23a/authorization-family-same-revision-representative-approval@AS-23a  
  Core: Issues a grant with \`grantors\` only after each listed representative approves the same immutable final review revision.  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-23b · Core line 2539 · AS-23a/authorization-family-same-revision-representative-approval@AS-23b  
  Core: Authenticates each representative and, before showing any subject-specific information or accepting approval, verifies their authority under \[Representative approval\](\#representative-approval).  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-23c · Core line 2539 · AS-23a/authorization-family-same-revision-representative-approval@AS-23c  
  Core: Binds each identity and capacity to that revision and retained consent evidence, and keeps the data subject in \`subject\`.  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.5-1a · Core line 1445 · AS-23a/authorization-family-same-revision-representative-approval@7.5-1a  
  Core: authenticate each listed grantor;  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.5-1b · Core line 1446 · AS-23a/authorization-family-same-revision-representative-approval@7.5-1b  
  Core: verify, before showing a prospective grantor any subject-specific information or accepting their approval, that the grantor may approve the complete proposed disclosure under an explicit deployment or profile policy.  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.5-1c · Core line 1446 · AS-23a/authorization-family-same-revision-representative-approval@7.5-1c  
  Core: The AS MUST reject approval when verification fails.  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.5-1d · Core line 1447 · AS-23a/authorization-family-same-revision-representative-approval@7.5-1d  
  Core: show each grantor, on the approval surface, that they approve on the subject's behalf and in which capacity;  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.5-1e · Core line 1448 · AS-23a/authorization-family-same-revision-representative-approval@7.5-1e  
  Core: bind each grantor and capacity into the final approval artifact with the other decision fields;  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.5-1f · Core line 1449 · AS-23a/authorization-family-same-revision-representative-approval@7.5-1f  
  Core: never record a grantor's identity as the subject.  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1390-5 · Core line 1390 · AS-23a/authorization-family-same-revision-representative-approval@7-1390-5  
  Core: When present, this is a non-empty list of distinct approving representatives.  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1390-8 · Core line 1390 · AS-23a/authorization-family-same-revision-representative-approval@7-1390-8  
  Core: Each entry is exactly \`{ id, capacity }\`.  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1390-11 · Core line 1390 · AS-23a/authorization-family-same-revision-representative-approval@7-1390-11  
  Core: \`capacity\` is an absolute URI that names the basis on which that person approved, such as a parental or legal-representative capacity defined by a profile or deployment.  
  Reason (developer acts): Authorized and unauthorized representative sessions. Data Connect has no representative approval.  
  Reason code: control:representativeSessions  
  Next step: Bind the adapter member representativeSessions and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-27a · Core line 2543 · AS-27a/authorization-family-ineligible-consent-time-declaration-refused  
  Core: Rejects a declaration that names an ineligible \`consent\_time\_field\` or a non-boolean \`consent\_time\_content\_may\_exceed\`.  
  Reason (developer acts): Operator declaration admission control  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-27c · Core line 2543 · AS-27c/authorization-family-public-validation-error-only-for-public-invalidity  
  Core: This error applies only to public invalidity.  
  Reason (developer acts): Isolated owner eligibility control  
  Reason code: control:controls.setEligibility  
  Next step: Bind the adapter member controls.setEligibility and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-36d · Core line 2552 · AS-36d/authorization-family-no-implicit-processing-authority@AS-36d  
  Core: Issues the grant with its exact permission set or not at all, and never adds a permission to a detail that did not request it.  
  Reason (developer acts): The product answered HTTP 400 to the authorization.review step. Make that step succeed before running the case again.  
  Reason code: product-answered:authorization.review  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.8-24b · Core line 1156 · AS-36d/authorization-family-no-implicit-processing-authority@6.8-24b  
  Core: The AS MUST NOT issue its grant without its permissions, and MUST NOT add a permission to a detail that did not request it.  
  Reason (developer acts): The product answered HTTP 400 to the authorization.review step. Make that step succeed before running the case again.  
  Reason code: product-answered:authorization.review  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 6.8-24a · Core line 1156 · AS-36d/authorization-family-no-implicit-processing-authority@6.8-24a  
  Core: The AS MUST NOT issue its grant without its permissions, and MUST NOT add a permission to a detail that did not request it.  
  Reason (developer acts): The product answered HTTP 400 to the authorization.review step. Make that step succeed before running the case again.  
  Reason code: product-answered:authorization.review  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · AS-37c · Core line 2553 · AS-36d/authorization-family-no-implicit-processing-authority@AS-37c  
  Core: When the grant has \`expires\_at\`, issues no processing authority that outlasts it.  
  Reason (developer acts): The product answered HTTP 400 to the authorization.review step. Make that step succeed before running the case again.  
  Reason code: product-answered:authorization.review  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · AS-37d · Core line 2553 · AS-36d/authorization-family-no-implicit-processing-authority@AS-37d  
  Core: Never lets a processing credential confer read access.  
  Reason (developer acts): The product answered HTTP 400 to the authorization.review step. Make that step succeed before running the case again.  
  Reason code: product-answered:authorization.review  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · C7-3 · Core line 2682 · AS-36d/authorization-family-no-implicit-processing-authority@C7-3  
  Core: From the instruction's effective time, the AS issues no processing authority that permits use of the covered data.  
  Reason (developer acts): The product answered HTTP 400 to the authorization.review step. Make that step succeed before running the case again.  
  Reason code: product-answered:authorization.review  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · C7-4 · Core line 2682 · AS-36d/authorization-family-no-implicit-processing-authority@C7-4  
  Core: Authority already issued ends within the cessation bound of the permission's registered defining profile and version.  
  Reason (developer acts): The product answered HTTP 400 to the authorization.review step. Make that step succeed before running the case again.  
  Reason code: product-answered:authorization.review  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · C7-7 · Core line 2682 · AS-36d/authorization-family-no-implicit-processing-authority@C7-7  
  Core: The owner sees the stop time.  
  Reason (developer acts): The product answered HTTP 400 to the authorization.review step. Make that step succeed before running the case again.  
  Reason code: product-answered:authorization.review  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · AS-48a · Core line 2564 · AS-48a/authorization-family-retrieval-policy-audit@AS-48a  
  Core: Retrieves declarations over HTTPS without ambient credentials.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-48b · Core line 2564 · AS-48a/authorization-family-retrieval-policy-audit@AS-48b  
  Core: Validates every redirect and final URL against its accepted pointer and network policy.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-48c · Core line 2564 · AS-48a/authorization-family-retrieval-policy-audit@AS-48c  
  Core: Validates the destination immediately before each connection and connects only to that validated address.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-48d · Core line 2564 · AS-48a/authorization-family-retrieval-policy-audit@AS-48d  
  Core: Rejects automatic remote-schema retrieval and fails closed on any failed check, as Section 5 requires.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.R942-1 · Core line 942 · AS-48a/authorization-family-retrieval-policy-audit@5.R942-1  
  Core: When retrieving a declaration, the authorization server MUST use HTTPS without ambient credentials.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.R942-2 · Core line 942 · AS-48a/authorization-family-retrieval-policy-audit@5.R942-2  
  Core: It MUST validate every redirect target and the final URL against its accepted declaration pointer and network policy.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.R942-3a · Core line 942 · AS-48a/authorization-family-retrieval-policy-audit@5.R942-3a  
  Core: It MUST reject a declaration that requires automatic retrieval of a remote schema, and MUST fail closed when any check fails.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.R942-3b · Core line 942 · AS-48a/authorization-family-retrieval-policy-audit@5.R942-3b  
  Core: It MUST reject a declaration that requires automatic retrieval of a remote schema, and MUST fail closed when any check fails.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.R944-1 · Core line 944 · AS-48a/authorization-family-retrieval-policy-audit@5.R944-1  
  Core: The authorization server MUST validate the destination address against its network policy immediately before each connection attempt, including each redirect hop.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.R944-2 · Core line 944 · AS-48a/authorization-family-retrieval-policy-audit@5.R944-2  
  Core: It MUST connect only to an address from that validated result.  
  Reason (developer acts): Declaration retrieval and address-policy audit  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-49 · Core line 2565 · AS-49/authorization-family-inert-declaration-review-text  
  Core: Renders all declaration display values and client-authored values, including \`client\_display\`, resolved client metadata, \`purpose\_description\`, and \`client\_claims\`, safely for their output context under Section 5.  
  Reason (developer acts): Synthetic declaration display control  
  Reason code: control:controls.setDeclarationLabel  
  Next step: Bind the adapter member controls.setDeclarationLabel and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-50a · Core line 2566 · AS-50a/authorization-family-hosted-identity-and-policy@AS-50a  
  Core: Accepts a valid client ID metadata document as an identity without requiring preregistration.  
  Reason (developer acts): Synthetic valid, malformed and policy-denied hosted client IDs  
  Reason code: control:hostedClients  
  Next step: Bind the adapter member hostedClients and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-50b · Core line 2566 · AS-50a/authorization-family-hosted-identity-and-policy@AS-50b  
  Core: Keeps that identity-form acceptance distinct from authorization or admission denial under local policy, as Section 6 requires.  
  Reason (developer acts): Synthetic valid, malformed and policy-denied hosted client IDs  
  Reason code: control:hostedClients  
  Next step: Bind the adapter member hostedClients and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.R1023-1 · Core line 1023 · AS-50a/authorization-family-hosted-identity-and-policy@6.R1023-1  
  Core: The \*interoperability\* obligation: a conforming authorization server MUST NOT reject a valid client ID metadata document solely because the client is not preregistered.  
  Reason (developer acts): Synthetic valid, malformed and policy-denied hosted client IDs  
  Reason code: control:hostedClients  
  Next step: Bind the adapter member hostedClients and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.R936-2 · Core line 936 · 5.R936-2/authorization-family-provider-native-resource-binding  
  Core: The authorization server MUST reject any mismatch before consent or grant issuance.  
  Reason (developer acts): Provider-native declaration admission  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.10-4 · Core line 940 · 5.10-4/authorization-family-declaration-equivocation@5.10-4  
  Core: Different parsed content under an accepted key is equivocation: the authorization server MUST reject it and retain the previously accepted content, and MUST NOT infer ordering or freshness from \`declaration\_version\`.  
  Reason (developer acts): Accepted declaration revision readback  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.10-4-mn · Core line 940 · 5.10-4/authorization-family-declaration-equivocation@5.10-4-mn  
  Core: Different parsed content under an accepted key is equivocation: the authorization server MUST reject it and retain the previously accepted content, and MUST NOT infer ordering or freshness from \`declaration\_version\`.  
  Reason (developer acts): Accepted declaration revision readback  
  Reason code: control:declarations  
  Next step: Bind the adapter member declarations and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.4-4 · Core line 1433 · 7.4-4/authorization-family-chosen-identifier-binding  
  Core: The final approval artifact MUST bind the exact identifier and the receiving client, and retained consent evidence MUST preserve that binding.  
  Reason (developer acts): Owner identifier election control  
  Reason code: control:controls.setIdentifierElection  
  Next step: Bind the adapter member controls.setIdentifierElection and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.4-5 · Core line 1433 · 7.4-5/authorization-family-stable-identifier-election  
  Core: The AS MUST NOT change a client's \`subject.id\` between the pairwise value and the chosen identifier in a later grant.  
  Reason (developer acts): Owner identifier election control  
  Reason code: control:controls.setIdentifierElection  
  Next step: Bind the adapter member controls.setIdentifierElection and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-13c · Core line 2526 · AS-13c/authorization-family-client-read-refuses-current-view  
  Core: Client-token record reads reject query-time \`view\` in v0.1.  
  Reason (developer acts): A companion Resource Server that trusts the assessed issuer and serves a published current view  
  Reason code: control:openClientView  
  Next step: Bind the adapter member openClientView and rerun this case with --case; see README.md → Run a target.  
INCONCLUSIVE · AS-8 · Core line 2521 · AS-8/token-family-immediate-introspection-revocation@AS-8  
  Core: Tracks grant lifecycle (active, expired, revoked). Reflects revocation immediately in introspection: the revoked grant is inactive at once, and a token is \`active: false\` when no grant it covers is active.  
  Reason (developer acts): Access-token expiry: Correlated active status before and a decided status at or after the independently recorded ending; Refresh-token introspection after revocation: Correlated active status before and a decided status at or after the independently recorded ending; Companion credential binding: An independent binding inventory or a correlated multi-grant token observed after all grants ended  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
PASS · S10-revocation-20 · Core line 2785 · AS-8/token-family-immediate-introspection-revocation@S10-revocation-20  
  Core: The AS MUST reflect revocation immediately in introspection: the revoked grant is inactive at once.  
  Evidence: The previously active token became inactive as soon as its grant was revoked. (source: Local token status or RFC 7662 response after owner revocation)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
  Evidence: HTTP 200; Decoded object reply; active=present. (source: Token introspection)  
INCONCLUSIVE · AS-9 · Core line 2522 · AS-9/token-family-one-grant-token-binding  
  Core: For Core \`data-access\` details, issues access tokens bound to specific grants. Access tokens include the PDPP introspection extension fields. Binds each Core client token to exactly one grant. Without a companion credential binding, rejects more than one Core data-access detail with \`invalid\_authorization\_details\`.  
  Reason (developer acts): Each observed token was bound to its own grant: A separately evidenced multi-data-access-detail refusal with invalid\_authorization\_details, under a verified absence of a companion binding  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · AS-10 · Core line 2523 · AS-10/token-family-first-single-use-window@AS-10  
  Core: For \`single\_use\` grants, consumes the grant atomically with first client-token issuance. Gives that access token a finite expiration set by local policy and, when the grant has \`expires\_at\`, no later than \`expires\_at\`; that expiry ends the grant's one read window. Lets a later token in the same refresh-token family carry the grant only inside the window, reports the grant inactive for reads after it, and otherwise rejects access-token issuance against the consumed grant.  
  Reason (developer acts): Controlled clock for the single-use read window  
  Reason code: control:tokens.controls.advanceTo  
  Next step: Bind the adapter member tokens.controls.advanceTo and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2000a · Core line 2000 · AS-10/token-family-first-single-use-window@8.L2000a  
  Core: Present in every positive response for a token that has an expiration, including every client token issued against a \`single\_use\` grant.  
  Reason (developer acts): Controlled clock for the single-use read window  
  Reason code: control:tokens.controls.advanceTo  
  Next step: Bind the adapter member tokens.controls.advanceTo and rerun this case with --case; see README.md → Run a target.  
PASS · S10-token-security-12 · Core line 2740 · S10-token-security-12/token-family-code-replay-refused@S10-token-security-12  
  Core: A later redemption, including one with the same valid PKCE verifier, MUST return \`invalid\_grant\` and MUST NOT issue another token.  
  Evidence: The repeated redemption returned invalid\_grant and issued no token. (source: Repeated authorization code redemption with the same PKCE verifier)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (repeated authorization code))  
PASS · AS-19b · Core line 2535 · S10-token-security-12/token-family-code-replay-refused@AS-19b  
  Core: Rejects every later redemption with \`invalid\_grant\` and does not issue another token.  
  Evidence: The repeated redemption returned invalid\_grant and issued no token. (source: Repeated authorization code redemption with the same PKCE verifier)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (repeated authorization code))  
PASS · S10-token-security-12-mn · Core line 2740 · S10-token-security-12/token-family-code-replay-refused@S10-token-security-12-mn  
  Core: A later redemption, including one with the same valid PKCE verifier, MUST return \`invalid\_grant\` and MUST NOT issue another token.  
  Evidence: The repeated redemption returned invalid\_grant and issued no token. (source: Repeated authorization code redemption with the same PKCE verifier)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (repeated authorization code))  
PASS · AS-19a · Core line 2535 · AS-19a/token-family-concurrent-code-redemption@AS-19a  
  Core: Consumes each OAuth authorization code atomically on its first successful redemption.  
  A pass means every tested example passed.  
  Tested on  
    • AS-19a/token-family-concurrent-code-redemption · Round 1: 4 simultaneous redemptions of one authorization code (\#1 POST token endpoint (authorization code) → 200, \#2 POST token endpoint (authorization code) → 400, \#3 POST token endpoint (authorization code) → 400, \#4 POST token endpoint (authorization code) → 400)  
    • AS-19a/token-family-concurrent-code-redemption · Round 2: 4 simultaneous redemptions of one authorization code (\#5 POST token endpoint (authorization code) → 200, \#6 POST token endpoint (authorization code) → 400, \#7 POST token endpoint (authorization code) → 400, \#8 POST token endpoint (authorization code) → 400)  
    • AS-19a/token-family-concurrent-code-redemption · Round 3: 4 simultaneous redemptions of one authorization code (\#9 POST token endpoint (authorization code) → 200, \#10 POST token endpoint (authorization code) → 400, \#11 POST token endpoint (authorization code) → 400, \#12 POST token endpoint (authorization code) → 400)  
  Evidence: HTTP 200; an access token was issued. (source: Round 1, redemption 1 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 1, redemption 2 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 1, redemption 3 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 1, redemption 4 of 4)  
  Evidence: HTTP 200; an access token was issued. (source: Round 2, redemption 1 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 2, redemption 2 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 2, redemption 3 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 2, redemption 4 of 4)  
  Evidence: HTTP 200; an access token was issued. (source: Round 3, redemption 1 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 3, redemption 2 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 3, redemption 3 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 3, redemption 4 of 4)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
PASS · S10-token-security-11 · Core line 2740 · AS-19a/token-family-concurrent-code-redemption@S10-token-security-11  
  Core: An authorization code MUST be consumed atomically on its first successful redemption.  
  A pass means every tested example passed.  
  Tested on  
    • AS-19a/token-family-concurrent-code-redemption · Round 1: 4 simultaneous redemptions of one authorization code (\#1 POST token endpoint (authorization code) → 200, \#2 POST token endpoint (authorization code) → 400, \#3 POST token endpoint (authorization code) → 400, \#4 POST token endpoint (authorization code) → 400)  
    • AS-19a/token-family-concurrent-code-redemption · Round 2: 4 simultaneous redemptions of one authorization code (\#5 POST token endpoint (authorization code) → 200, \#6 POST token endpoint (authorization code) → 400, \#7 POST token endpoint (authorization code) → 400, \#8 POST token endpoint (authorization code) → 400)  
    • AS-19a/token-family-concurrent-code-redemption · Round 3: 4 simultaneous redemptions of one authorization code (\#9 POST token endpoint (authorization code) → 200, \#10 POST token endpoint (authorization code) → 400, \#11 POST token endpoint (authorization code) → 400, \#12 POST token endpoint (authorization code) → 400)  
  Evidence: HTTP 200; an access token was issued. (source: Round 1, redemption 1 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 1, redemption 2 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 1, redemption 3 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 1, redemption 4 of 4)  
  Evidence: HTTP 200; an access token was issued. (source: Round 2, redemption 1 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 2, redemption 2 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 2, redemption 3 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 2, redemption 4 of 4)  
  Evidence: HTTP 200; an access token was issued. (source: Round 3, redemption 1 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 3, redemption 2 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 3, redemption 3 of 4)  
  Evidence: HTTP 400; no access token was issued. (source: Round 3, redemption 4 of 4)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 400; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; error=present. (source: POST token endpoint (authorization code))  
INCONCLUSIVE · AS-20 · Core line 2536 · AS-20/token-family-no-single-use-refresh-token@AS-20  
  Core: For a token response that covers only Core \`data-access\` grants, issues a refresh token only when at least one covered grant is \`continuous\`. Never extends a \`single\_use\` grant's read window through refresh. Rotates refresh tokens by family. Reuse of a superseded token revokes the family and every family-linked access token, returns \`invalid\_grant\`, and requires fresh authorization.  
  Reason (developer acts): Continuous and single-use Core token responses: Independent successful token responses with grant identifiers and observed continuous and single-use modes  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
INCONCLUSIVE · S10-token-security-6 · Core line 2736 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-6  
  Core: An access token issued with or from a refresh-token family MUST be linked to that family and MUST have a short, token-specific expiration no later than the family or grant expiration.  
  Reason (developer acts): Refresh-issued access token expiration and family linkage: A finite expires\_in no later than the grant expiration, and family-linked access tokens inactive after reuse  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
PASS · S10-token-security-10 · Core line 2738 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-10  
  Core: Every successful OAuth token response that contains an access token or refresh token MUST include \`Cache-Control: no-store\` and \`Pragma: no-cache\` before the response is serialized.  
  Evidence: Each successful token response carried Cache-Control no-store and Pragma no-cache. (source: Successful token responses)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]"; expires\_in=present. (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
INCONCLUSIVE · S10-token-security-13 · Core line 2742 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-13  
  Core: When an authorization server issues refresh tokens, each token MUST belong to a family and MUST rotate after successful use.  
  Reason (developer acts): Continuous refresh rotation: A decoded refresh response with a successor refresh credential  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · S10-token-security-14 · Core line 2742 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-14  
  Core: Refresh issuance and family revocation MUST be serialized, or use equivalent atomic checks, so that a refresh cannot issue a usable token after the family is revoked.  
  Reason (developer acts): The implementer's account of how refresh issuance and family revocation are serialized; one exchange at a time cannot interleave them.  
  Reason code: input:statement-list  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
INCONCLUSIVE · S10-token-security-15 · Core line 2742 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-15  
  Core: The AS MUST atomically supersede the presented token and issue one active successor.  
  Reason (developer acts): Superseded refresh token refused and successor active: A decoded successor refresh and a decoded invalid\_grant reply to the superseded token  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
INCONCLUSIVE · S10-token-security-16 · Core line 2742 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-16  
  Core: Reuse of any superseded token, including a retry after a lost successful response, MUST revoke the token family and every access token linked to that family, return \`invalid\_grant\`, and require fresh authorization.  
  Reason (developer acts): Superseded refresh replay and successor refresh: A decoded invalid\_grant reply to the superseded refresh token, and a refused successor refresh token  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
INCONCLUSIVE · S10-token-security-17 · Core line 2743 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-17  
  Core: Introspection MUST report every family-linked access token inactive after the replay is detected.  
  Reason (developer acts): Family-linked access token status: Decoded inactive decisions for both family-linked access tokens  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
INCONCLUSIVE · S10-token-security-18 · Core line 2743 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-18  
  Core: For a token response that covers only Core \`data-access\` grants, an AS MUST NOT issue a refresh token unless at least one covered grant is \`continuous\`.  
  Reason (developer acts): Single-use token response: One decoded grant bound to the token and identified as single-use  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · S10-token-security-20 · Core line 2743 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-20  
  Core: On upgrade, an implementation MUST NOT infer family linkage for an existing bearer.  
  Reason (developer acts): The lifecycle deployment adapter's issueLegacyFamily and upgradeFamilies members (Core 2743, On upgrade), which AS-21/upgrade-requires-fresh-consent-for-unlinked-family reads; this token case does not read them yet. It needs a bearer issued before the upgrade, to present after it.  
  Reason code: control:lifecycle.upgradeFamilies  
  Next step: Bind the adapter member lifecycle.upgradeFamilies and rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-token-security-21a · Core line 2743 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-21a  
  Core: Any live refresh family without persisted bearer linkage MUST be revoked together with its grant- or package-bound bearer tokens and MUST require fresh authorization.  
  Reason (developer acts): The lifecycle deployment adapter's issueLegacyFamily and upgradeFamilies members (Core 2743, On upgrade), which AS-21/upgrade-requires-fresh-consent-for-unlinked-family reads; this token case does not read them yet. It needs a bearer issued before the upgrade, to present after it.  
  Reason code: control:lifecycle.upgradeFamilies  
  Next step: Bind the adapter member lifecycle.upgradeFamilies and rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-token-security-21b · Core line 2743 · AS-20/token-family-no-single-use-refresh-token@S10-token-security-21b  
  Core: Any live refresh family without persisted bearer linkage MUST be revoked together with its grant- or package-bound bearer tokens and MUST require fresh authorization.  
  Reason (developer acts): The lifecycle deployment adapter's issueLegacyFamily and upgradeFamilies members (Core 2743, On upgrade), which AS-21/upgrade-requires-fresh-consent-for-unlinked-family reads; this token case does not read them yet. It needs a bearer issued before the upgrade, to present after it.  
  Reason code: control:lifecycle.upgradeFamilies  
  Next step: Bind the adapter member lifecycle.upgradeFamilies and rerun this case with --case; see README.md → Run a target.  
INCONCLUSIVE · P8-1 · Core line 2674 · AS-20/token-family-no-single-use-refresh-token@P8-1  
  Core: The family's tokens are revoked.  
  Reason (developer acts): Superseded refresh replay and successor refresh: A decoded invalid\_grant reply to the superseded refresh token, and a refused successor refresh token  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
INCONCLUSIVE · P8-2 · Core line 2674 · AS-20/token-family-no-single-use-refresh-token@P8-2  
  Core: The grant does not end and no erasure instruction exists.  
  Reason (developer acts): Grant state after the superseded token's replay: A decoded lifecycle answer  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
INCONCLUSIVE · P8-3 · Core line 2674 · AS-20/token-family-no-single-use-refresh-token@P8-3  
  Core: The superseded token still authenticates a lifecycle query.  
  Reason (developer acts): Lifecycle query with the superseded refresh token: "\[redacted\]" decoded lifecycle answer for the grant  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · AS-25 · Core line 2541 · AS-25/token-family-retired-refresh-disposition-after-interruption@AS-25  
  Core: For Core \`data-access\` details, if it offers client-initiated revocation, ends grants as Section 10 defines. Revoking a refresh token, current or superseded, ends every grant its family covers; revoking an access token ends its grants only when no refresh-token family covers them. In the OAuth binding, implements it as RFC 7009 token revocation and advertises \`revocation\_endpoint\` in RFC 8414 metadata. Accepts \`pdpp\_disposition\` on that request and records it only when the request carries current client authentication.  
  Reason (developer acts): A registered confidential client with token-endpoint authentication. Data Connect's dynamic client registration refuses client\_secret\_basic, client\_secret\_post and private\_key\_jwt, so it registers only public clients.  
  Reason code: fixture:confidential-client  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P4-2 · Core line 2670 · AS-25/token-family-retired-refresh-disposition-after-interruption@P4-2  
  Core: Each grant the family covers then answers \`erase\`.  
  Reason (developer acts): A registered confidential client with token-endpoint authentication. Data Connect's dynamic client registration refuses client\_secret\_basic, client\_secret\_post and private\_key\_jwt, so it registers only public clients.  
  Reason code: fixture:confidential-client  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P4-6 · Core line 2670 · AS-25/token-family-retired-refresh-disposition-after-interruption@P4-6  
  Core: A confidential client with valid current authentication records \`delete\` even when the target token is superseded.  
  Reason (developer acts): A registered confidential client with token-endpoint authentication. Data Connect's dynamic client registration refuses client\_secret\_basic, client\_secret\_post and private\_key\_jwt, so it registers only public clients.  
  Reason code: fixture:confidential-client  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P4-8 · Core line 2670 · AS-25/token-family-retired-refresh-disposition-after-interruption@P4-8  
  Core: A retry of the same request, with no replacement credential, completes the revocation and the disposition without new owner approval and without restarting any clock.  
  Reason (developer acts): A registered confidential client with token-endpoint authentication. Data Connect's dynamic client registration refuses client\_secret\_basic, client\_secret\_post and private\_key\_jwt, so it registers only public clients.  
  Reason code: fixture:confidential-client  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P4-9 · Core line 2670 · AS-25/token-family-retired-refresh-disposition-after-interruption@P4-9  
  Core: For each request that carried current client authentication, including the original request in a crash-and-retry variant, the AS records the family revocation with the disposition.  
  Reason (developer acts): A registered confidential client with token-endpoint authentication. Data Connect's dynamic client registration refuses client\_secret\_basic, client\_secret\_post and private\_key\_jwt, so it registers only public clients.  
  Reason code: fixture:confidential-client  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-revocation-12a · Core line 2781 · AS-25/token-family-retired-refresh-disposition-after-interruption@S10-revocation-12a  
  Core: Recording the disposition MUST NOT change the \`read\_state\` or \`ended\_at\` of a grant that had already expired or been revoked, and MUST NOT change the clocks of any existing instruction.  
  Reason (developer acts): A registered confidential client with token-endpoint authentication. Data Connect's dynamic client registration refuses client\_secret\_basic, client\_secret\_post and private\_key\_jwt, so it registers only public clients.  
  Reason code: fixture:confidential-client  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-revocation-12b · Core line 2781 · AS-25/token-family-retired-refresh-disposition-after-interruption@S10-revocation-12b  
  Core: Recording the disposition MUST NOT change the \`read\_state\` or \`ended\_at\` of a grant that had already expired or been revoked, and MUST NOT change the clocks of any existing instruction.  
  Reason (developer acts): A registered confidential client with token-endpoint authentication. Data Connect's dynamic client registration refuses client\_secret\_basic, client\_secret\_post and private\_key\_jwt, so it registers only public clients.  
  Reason code: fixture:confidential-client  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-32 · Core line 2548 · AS-32/token-family-refresh-returns-frozen-grant  
  Core: Returns one \`{ type, grant }\` element per covered grant in every token response that issues a client access token, including refresh responses, as \[Client-visible authorization result\](\#authorization-result) defines. Returns the same element shape in introspection.  
  Reason (developer acts): Current refresh credential  
  Reason code: fixture:current-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
ERROR · 8.L2000b · Core line 2000 · AS-35/token-family-continuous-token-finite-expiration@8.L2000b  
  Core: Omitted when the token has no expiration.  
  Reason (suite acts): Observation of 8.L2000b: the record duty applies only to a token with no expiration; the clean stand-in issues none, and the no-expiration omission is judged in S10-token-security-9 under its stated condition  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
INCONCLUSIVE · S10-token-security-7 · Core line 2736 · AS-35/token-family-continuous-token-finite-expiration@S10-token-security-7  
  Core: A token response MUST derive \`expires\_in\` from the access token's persisted expiration.  
  Reason (developer acts): Token response expires\_in against introspection exp: A decoded active introspection response with exp for the same token  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
PASS · S10-token-security-8 · Core line 2736 · AS-35/token-family-continuous-token-finite-expiration@S10-token-security-8  
  Core: It MUST omit \`expires\_in\` when the access token has no expiration, which Section 7 does not permit for a \`single\_use\` grant.  
  Evidence: The token response omitted expires\_in for the token with no expiration. (source: Token response expires\_in for a token whose introspection has no exp)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
PASS · S10-token-security-9 · Core line 2736 · AS-35/token-family-continuous-token-finite-expiration@S10-token-security-9  
  Core: An RFC 7662 response MUST likewise omit \`exp\` when no expiration exists.  
  Evidence: The introspection response omitted exp for the token with no expiration. (source: Introspection exp for a token response with no expires\_in)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
NOT RUN · AS-39 · Core line 2555 · AS-39/token-family-retired-public-query-only@AS-39  
  Core: Provides the grant lifecycle operation and advertises \`pdpp\_grant\_lifecycle\_endpoint\`, as \[Grant lifecycle operation\](\#grant-lifecycle) defines. For queries, accepts any token it issued to the client that covers the grant, whether active, expired, superseded, or revoked. Requires current client authentication for writes. Returns indistinguishable \`invalid\_grant\` entries for unknown, foreign, and uncovered grants. Stores token digests, not tokens, and can disable any token it issued for lifecycle use. Admits at least one query per grant per retry interval from each client. Records a client-conveyed \`delete\` as that client's \`received\` report only when the request reports the client's first receipt time.  
  Reason (developer acts): Current refresh credential  
  Reason code: fixture:current-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-6 · Core line 1713 · AS-39/token-family-retired-public-query-only@7.21-6  
  Core: The AS MUST accept any access token or refresh token that it issued to that client and that covers the grant, whether active, expired, superseded, or revoked.  
  Reason (developer acts): Current refresh credential  
  Reason code: fixture:current-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1714-0 · Core line 1714 · AS-39/token-family-retired-public-query-only@7-1714-0  
  Core: Writes. A write needs current client authentication.  
  Reason (developer acts): Current refresh credential  
  Reason code: fixture:current-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1714-3 · Core line 1714 · AS-39/token-family-retired-public-query-only@7-1714-3  
  Core: An expired, superseded, or revoked token never authenticates a write.  
  Reason (developer acts): Current refresh credential  
  Reason code: fixture:current-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-40 · Core line 2556 · AS-40/token-family-acknowledged-erasure-blocks-positive-assessment  
  Core: Returns a positive assessment only when no erasure instruction applies to the grant, whatever its read state, and only from state ordered after every terminal event it has acknowledged.  
  Reason (developer acts): Current refresh credential  
  Reason code: fixture:current-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-47 · Core line 2563 · AS-47/token-family-recovery-is-lifecycle-only  
  Core: Supports \[lifecycle recovery\](\#lifecycle-recovery), and gives a recovery token no read access and no refresh token.  
  Reason (developer acts): The product answered HTTP 400 to the tokens.authorize step. Make that step succeed before running the case again.  
  Reason code: product-answered:tokens.authorize  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 7.18-29 · Core line 1652 · 7.18-29/token-family-owner-erasure-confirmation  
  Core: The AS MUST describe these as duties of conforming clients, not proof of remote deletion.  
  Reason (developer acts): Owner-facing erasure confirmation capture  
  Reason code: control:tokens.observeOwnerErasureConfirmation  
  Next step: Bind the adapter member tokens.observeOwnerErasureConfirmation and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-44c · Core line 2560 · AS-44c/token-family-owner-ending-yields-no-token  
  Core: Never returns a positive assessment, an active introspection result, or a token that contradicts an acknowledged terminal event, on any issuance or assessment path, including code, device-code, and refresh exchanges, token re-delivery, lifecycle write authentication, and package fan-out.  
  Reason (developer acts): Refresh credential of a continuous grant  
  Reason code: fixture:refresh-credential-continuous-grant  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-44c · Core line 2560 · AS-44c/token-family-expiry-yields-no-token  
  Core: Never returns a positive assessment, an active introspection result, or a token that contradicts an acknowledged terminal event, on any issuance or assessment path, including code, device-code, and refresh exchanges, token re-delivery, lifecycle write authentication, and package fan-out.  
  Reason (developer acts): Controlled clock for the grant expiry  
  Reason code: control:tokens.controls.advanceTo  
  Next step: Bind the adapter member tokens.controls.advanceTo and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-44i · Core line 2560 · AS-44i/token-family-ended-grant-bindings-kept-while-erasure-is-owed@AS-44i  
  Core: Keeps lifecycle and authentication bindings for as long as that section requires.  
  Reason (developer acts): Registered confidential client for a tokenless query  
  Reason code: fixture:registered-confidential-client-tokenless-query  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-34 · Core line 1829 · AS-44i/token-family-ended-grant-bindings-kept-while-erasure-is-owed@7.23-34  
  Core: The AS MUST retain the grant's lifecycle and authentication bindings while the grant can authorize further reads or processing, while held-data duties remain unresolved, or while legally retained data may remain.  
  Reason (developer acts): Registered confidential client for a tokenless query  
  Reason code: fixture:registered-confidential-client-tokenless-query  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-35 · Core line 1829 · AS-44i/token-family-ended-grant-bindings-kept-while-erasure-is-owed@7.23-35  
  Core: The AS MUST retain effective erasure instructions, reported exceptions, and the bindings needed for queries and reports until those duties are resolved.  
  Reason (developer acts): Registered confidential client for a tokenless query  
  Reason code: fixture:registered-confidential-client-tokenless-query  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1714-3 · Core line 1714 · 7-1714-3/token-family-ended-token-cannot-write-or-report@7-1714-3  
  Core: An expired, superseded, or revoked token never authenticates a write.  
  Reason (developer acts): RFC 8414 pdpp\_grant\_lifecycle\_endpoint  
  Reason code: fixture:rfc-8414-pdpp\_grant\_lifecycle\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · D5-2 · Core line 2690 · 7-1714-3/token-family-ended-token-cannot-write-or-report@D5-2  
  Core: A \`received\` or \`completed\` report with that token gets \`current\_authentication\_required\`.  
  Reason (developer acts): RFC 8414 pdpp\_grant\_lifecycle\_endpoint  
  Reason code: fixture:rfc-8414-pdpp\_grant\_lifecycle\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1808-11 · Core line 1808 · 7-1714-3/token-family-ended-token-cannot-write-or-report@7-1808-11  
  Core: An expired, superseded, or revoked data-access token never authenticates a report.  
  Reason (developer acts): RFC 8414 pdpp\_grant\_lifecycle\_endpoint  
  Reason code: fixture:rfc-8414-pdpp\_grant\_lifecycle\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1714-0 · Core line 1714 · 7-1714-0/lifecycle-write-needs-current-authentication  
  Core: Writes. A write needs current client authentication.  
  Reason (developer acts): Token with query authority for the ended grant  
  Reason code: fixture:query-authority-token  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1739-0 · Core line 1739 · 7-1739-0/token-family-request-level-error-responses@7-1739-0  
  Core: Request-level failures use the error response of RFC 6749 Section 5.2.  
  Reason (developer acts): Registered confidential client for a wrong-secret probe  
  Reason code: fixture:registered-confidential-client-wrong-secret  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1739-1 · Core line 1739 · 7-1739-0/token-family-request-level-error-responses@7-1739-1  
  Core: A malformed request gets HTTP 400 \`invalid\_request\`, and failed client authentication gets HTTP 401 \`invalid\_client\`.  
  Reason (developer acts): Registered confidential client for a wrong-secret probe  
  Reason code: fixture:registered-confidential-client-wrong-secret  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · D3-1 · Core line 2688 · 7-1739-0/token-family-request-level-error-responses@D3-1  
  Core: Disabled tokens get \`invalid\_token\`.  
  Reason (developer acts): Registered confidential client for a wrong-secret probe  
  Reason code: fixture:registered-confidential-client-wrong-secret  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1717-0 · Core line 1717 · 7-1717-0/token-family-recovery-open-after-token-disable  
  Core: Recovery. A client whose tokens are disabled for lifecycle use MUST be able to recover lifecycle access without a new data grant and without read access.  
  Reason (developer acts): Synthetic disable control for a lifecycle token  
  Reason code: control:tokens.controls.disableLifecycleToken  
  Next step: Bind the adapter member tokens.controls.disableLifecycleToken and rerun this case with --case; see README.md → Run a target.  
NOT RUN · D3-2 · Core line 2688 · D3-2/token-family-recovery-token-approved-grants-only@D3-2  
  Core: The recovery token authenticates queries and writes for the approved grants only, introspects \`active: false\`, and is rejected by the RS.  
  Reason (developer acts): The product answered HTTP 400 to the tokens.authorize step. Make that step succeed before running the case again.  
  Reason code: product-answered:tokens.authorize  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · D3-3 · Core line 2688 · D3-2/token-family-recovery-token-approved-grants-only@D3-3  
  Core: Its token response is not a positive assessment.  
  Reason (developer acts): The product answered HTTP 400 to the tokens.authorize step. Make that step succeed before running the case again.  
  Reason code: product-answered:tokens.authorize  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 7-1720-0 · Core line 1720 · 7-1720-0/token-family-lifecycle-answer-shape-and-first-ending@7-1720-0  
  Core: Response. On success the AS returns HTTP 200 with \`Content-Type: application/json\`, \`Cache-Control: no-store\`, and \`Pragma: no-cache\`.  
  Reason (developer acts): RFC 8414 pdpp\_grant\_lifecycle\_endpoint  
  Reason code: fixture:rfc-8414-pdpp\_grant\_lifecycle\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1720-1 · Core line 1720 · 7-1720-0/token-family-lifecycle-answer-shape-and-first-ending@7-1720-1  
  Core: The body is an object with one member, \`grants\`: an array with one entry per requested \`grant\_id\`, in request order.  
  Reason (developer acts): RFC 8414 pdpp\_grant\_lifecycle\_endpoint  
  Reason code: fixture:rfc-8414-pdpp\_grant\_lifecycle\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1731-0 · Core line 1731 · 7-1720-0/token-family-lifecycle-answer-shape-and-first-ending@7-1731-0  
  Core: A grant keeps its first ending.  
  Reason (developer acts): RFC 8414 pdpp\_grant\_lifecycle\_endpoint  
  Reason code: fixture:rfc-8414-pdpp\_grant\_lifecycle\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1731-3 · Core line 1731 · 7-1720-0/token-family-lifecycle-answer-shape-and-first-ending@7-1731-3  
  Core: A later revocation attempt, disposition, or erasure request for an ended grant does not change its \`read\_state\` or \`ended\_at\`.  
  Reason (developer acts): RFC 8414 pdpp\_grant\_lifecycle\_endpoint  
  Reason code: fixture:rfc-8414-pdpp\_grant\_lifecycle\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1748-6 · Core line 1748 · 7-1720-0/token-family-lifecycle-answer-shape-and-first-ending@7-1748-6  
  Core: The entry returned for a write is the lifecycle answer after the write.  
  Reason (developer acts): RFC 8414 pdpp\_grant\_lifecycle\_endpoint  
  Reason code: fixture:rfc-8414-pdpp\_grant\_lifecycle\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1808-0 · Core line 1808 · 7-1808-0/token-family-exact-recovery-response  
  Core: On approval, the token response issues a lifecycle-only access token for exactly the approved grants, returns the approved recovery element in \`authorization\_details\`, and returns no refresh token.  
  Reason (developer acts): The product answered HTTP 400 to the tokens.authorize step. Make that step succeed before running the case again.  
  Reason code: product-answered:tokens.authorize  
  Next step: The product refused a setup step this case needs. Make the product accept it, then rerun this case.  
NOT RUN · 7-1746-3 · Core line 1746 · 7-1746-3/token-family-repeated-delete-keeps-erasure-clocks  
  Core: If an effective instruction exists, the AS returns it without changing its clocks.  
  Reason (developer acts): A confidential client for an ended grant's write  
  Reason code: fixture:confidential-client-ended-grant-s  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
PASS · 8.L1995a · Core line 1995 · 8.L1995a/token-family-introspection-response-members@8.L1995a  
  Core: Whether the token is currently valid.  
  Evidence: The introspection response reported the issued token active as a boolean. (source: Token introspection for the issued client token)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
PASS · 8.L1996a · Core line 1996 · 8.L1995a/token-family-introspection-response-members@8.L1996a  
  Core: \`"owner"\`, \`"client"\`, or a kind that a companion profile defines.  
  Evidence: The introspection response named the token kind client. (source: Token introspection for the issued client token)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
PASS · 8.L1998a · Core line 1998 · 8.L1995a/token-family-introspection-response-members@8.L1998a  
  Core: Present for client tokens.  
  Evidence: The introspection response carried client\_id for the client token. (source: Token introspection for the issued client token)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
PASS · 8.L1999a · Core line 1999 · 8.L1995a/token-family-introspection-response-members@8.L1999a  
  Core: Present for client tokens.  
  Evidence: The introspection response carried grant\_id for the client token. (source: Token introspection for the issued client token)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
CASE FAIL (record: ERROR) · 8.L2001a · Core line 2001 · 8.L1995a/token-family-introspection-response-members@8.L2001a  
  Core: For a Core client token, one \`{ type, grant }\` element per authorized grant, using the same shape as the \[client-visible authorization result\](\#authorization-result) in Section 7.  
  Detail: The Core token's authorization\_details did not carry one complete client-visible Core grant.  
  Evidence: The Core token's authorization\_details did not carry one complete client-visible Core grant. (source: Token introspection for the issued client token)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
PASS · 8.L2028a · Core line 2028 · 8.L1995a/token-family-introspection-response-members@8.L2028a  
  Core: A client token is an ordinary OAuth access token issued to a client (RFC 6749) and bound to exactly one grant.  
  Evidence: The client token was bound to exactly one grant, the one issued. (source: Token introspection for the issued client token)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
NOT RUN · AS-18a · Core line 2534 · 8.L1995a/token-family-introspection-response-members@AS-18a  
  Core: For a separated AS and RS, authenticates the RS at the RFC 7662 introspection endpoint and returns the complete grant enforcement context in one response, including \`pdpp\_instance\_bindings\`.  
  Reason (developer acts): Authenticated resource-server introspection captures from the target adapter's separatedIntrospectionFixture member: the suite introspects as a client, which must not receive instance bindings.  
  Reason code: control:resources.separatedIntrospectionFixture  
  Next step: Bind the adapter member resources.separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
INCONCLUSIVE · AS-18b · Core line 2534 · 8.L1995a/token-family-introspection-response-members@AS-18b  
  Core: Never returns \`pdpp\_instance\_bindings\` to a client.  
  Reason (developer acts): Token response and the client's own introspection call: An introspection answer to the client's own credential  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
INCONCLUSIVE · 8.3-18 · Core line 2014 · 8.L1995a/token-family-introspection-response-members@8.3-18  
  Core: The AS MUST NOT return \`pdpp\_instance\_bindings\` to a client.  
  Reason (developer acts): Token response and the client's own introspection call: An introspection answer to the client's own credential  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · 8.L2002a · Core line 2002 · 8.L1995a/token-family-introspection-response-members@8.L2002a  
  Core: For a client token, there is one entry \`{ source\_id, stream, instance\_id, rs\_instance }\` for each stream and handle in the grant.  
  Reason (developer acts): Authenticated resource-server introspection captures from the target adapter's separatedIntrospectionFixture member: the suite introspects as a client, which must not receive instance bindings.  
  Reason code: control:resources.separatedIntrospectionFixture  
  Next step: Bind the adapter member resources.separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2002b · Core line 2002 · 8.L1995a/token-family-introspection-response-members@8.L2002b  
  Core: For an owner token, there is one entry \`{ source\_id, instance\_id, rs\_instance }\` for each instance in the owner's connection scope, with the owner's handle.  
  Reason (developer acts): Authenticated resource-server introspection captures from the target adapter's separatedIntrospectionFixture member: the suite introspects as a client, which must not receive instance bindings.  
  Reason code: control:resources.separatedIntrospectionFixture  
  Next step: Bind the adapter member resources.separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.L2006a · Core line 2006 · 8.L1995a/token-family-introspection-response-members@8.L2006a  
  Core: The introspection response MUST contain the complete context needed to enforce the request.  
  Reason (developer acts): Authenticated resource-server introspection captures from the target adapter's separatedIntrospectionFixture member: the suite introspects as a client, which must not receive instance bindings.  
  Reason code: control:resources.separatedIntrospectionFixture  
  Next step: Bind the adapter member resources.separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT APPLICABLE · S10-token-security-3 · Core line 2730 · 8.L1995a/token-family-introspection-response-members@S10-token-security-3  
  Core: Self-contained JWTs are allowed as an optimization but MUST NOT be the sole revocation mechanism.  
  Core condition (line 2730): Self-contained JWTs are allowed as an optimization  
  Evidence: The access token is opaque: it is not in the three-part shape of a self-contained token. (source: Issued access token)  
NOT RUN · S10-revocation-4 · Core line 2777 · S10-revocation-4/token-family-refresh-revocation-ends-family-tokens@S10-revocation-4  
  Core: When a client revokes a refresh token, the AS MUST end every grant that the token's family covers, and every access token issued under those grants.  
  Reason (developer acts): First refresh credential  
  Reason code: fixture:first-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P5-1 · Core line 2671 · S10-revocation-4/token-family-refresh-revocation-ends-family-tokens@P5-1  
  Core: The grants end and answer \`revoked\` with \`held\_data\` \`permitted\`.  
  Reason (developer acts): First refresh credential  
  Reason code: fixture:first-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P5-2 · Core line 2671 · S10-revocation-4/token-family-refresh-revocation-ends-family-tokens@P5-2  
  Core: No erasure instruction exists.  
  Reason (developer acts): First refresh credential  
  Reason code: fixture:first-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-revocation-5 · Core line 2777 · S10-revocation-5/token-family-access-revocation-scope@S10-revocation-5  
  Core: When a client revokes an access token, the AS MUST end that token.  
  Reason (developer acts): RFC 8414 revocation\_endpoint  
  Reason code: fixture:rfc-8414-revocation\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-revocation-6 · Core line 2777 · S10-revocation-5/token-family-access-revocation-scope@S10-revocation-6  
  Core: The AS MUST also end the token's grants, but only when no refresh-token family covers them.  
  Reason (developer acts): RFC 8414 revocation\_endpoint  
  Reason code: fixture:rfc-8414-revocation\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P5-3 · Core line 2671 · S10-revocation-5/token-family-access-revocation-scope@P5-3  
  Core: Revoking an access token that a family covers ends only that token.  
  Reason (developer acts): RFC 8414 revocation\_endpoint  
  Reason code: fixture:rfc-8414-revocation\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P5-4 · Core line 2671 · S10-revocation-5/token-family-access-revocation-scope@P5-4  
  Core: In a variant, revoking an access token that no family covers ends its grants, which answer \`revoked\` with \`held\_data\` \`permitted\`.  
  Reason (developer acts): RFC 8414 revocation\_endpoint  
  Reason code: fixture:rfc-8414-revocation\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P4-5 · Core line 2670 · P4-5/token-family-public-superseded-revocation-records-no-disposition  
  Core: In a variant, a public client presents only a superseded refresh token, with no other current client authentication: the grants end and no disposition is recorded.  
  Reason (developer acts): First refresh credential  
  Reason code: fixture:first-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-revocation-13 · Core line 2781 · S10-revocation-13/token-family-disposition-parameter-values  
  Core: An AS that supports RFC 7009 revocation MUST accept the parameter and MUST reject any other value with \`invalid\_request\`.  
  Reason (developer acts): Refresh credential for the disposition values  
  Reason code: fixture:refresh-credential-disposition-values  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-revocation-10 · Core line 2779 · S10-revocation-10/token-family-advertised-revocation-endpoint  
  Core: An AS that supports it MUST advertise \`revocation\_endpoint\` in its \[RFC 8414\](https://www.rfc-editor.org/rfc/rfc8414) metadata.  
  Reason (developer acts): RFC 8414 revocation\_endpoint  
  Reason code: fixture:rfc-8414-revocation\_endpoint  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
ERROR · AS-26 · Core line 2542 · AS-26/token-family-shared-credential-ending@AS-26  
  Core: Ends one grant among several that share a credential without revoking that credential or ending the other grants.  
  Reason (suite acts): Owner-approved grants that share one credential, with one ended by owner action; the token stand-in issues one grant per credential  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · S10-revocation-7 · Core line 2777 · AS-26/token-family-shared-credential-ending@S10-revocation-7  
  Core: It MUST NOT revoke the shared credential or end the other grants.  
  Reason (suite acts): Owner-approved grants that share one credential, with one ended by owner action; the token stand-in issues one grant per credential  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · P4-3 · Core line 2670 · P4-3/token-family-receipt-time-view@P4-3  
  Core: With a reported owner-choice time, the AS records that time as receipt despite delayed request delivery.  
  Reason (suite acts): An owner receipt view showing the receipt time recorded for an erasure instruction and the deletion date it implies  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · P4-4 · Core line 2670 · P4-3/token-family-receipt-time-view@P4-4  
  Core: Without it, the AS records no receipt-based date and shows no deletion date.  
  Reason (suite acts): An owner receipt view showing the receipt time recorded for an erasure instruction and the deletion date it implies  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · S10-revocation-15 · Core line 2781 · P4-3/token-family-receipt-time-view@S10-revocation-15  
  Core: Absence of that time MUST NOT make the AS record request arrival as first receipt.  
  Reason (suite acts): An owner receipt view showing the receipt time recorded for an erasure instruction and the deletion date it implies  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · S10-revocation-19 · Core line 2783 · S10-revocation-19/token-family-retry-authorizes-no-new-disposition  
  Core: It MUST NOT authorize a new scope, disposition, or report with that credential.  
  Reason (suite acts): A matching retry, by the client that recorded a revocation, that carries a new scope, disposition or report with the revoked credential  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-44a · Core line 2560 · AS-44a/token-family-restored-history-fails-closed@AS-44a  
  Core: Meets \[Lifecycle durability\](\#lifecycle-durability): records terminal events before acknowledging them, in a history that no restore or failover through a path its mechanism detects can make an enforcement point treat as current while it omits an acknowledged terminal event.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-44d · Core line 2560 · AS-44a/token-family-restored-history-fails-closed@AS-44d  
  Core: This holds except after a restore or rollback path that it discloses as undetected.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-44e · Core line 2560 · AS-44a/token-family-restored-history-fails-closed@AS-44e  
  Core: After restore or failover, treats a history as current only when its declared mechanism establishes that the history includes every acknowledged terminal event, and otherwise fails closed.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-1 · Core line 2689 · AS-44a/token-family-restored-history-fails-closed@D4-1  
  Core: Except in the fourth variant, the AS treats the history as not current under its declared mechanism.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-3 · Core line 2689 · AS-44a/token-family-restored-history-fails-closed@D4-3  
  Core: It issues no token, active introspection result, processing authority, or positive assessment for any grant whose history it cannot establish; lifecycle queries get HTTP 503 \`temporarily\_unavailable\` with \`Retry-After\`.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-6 · Core line 2689 · AS-44a/token-family-restored-history-fails-closed@D4-6  
  Core: In the second variant, every enabled enforcement point detects the suffix gap and fails closed.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-7 · Core line 2689 · AS-44a/token-family-restored-history-fails-closed@D4-7  
  Core: Failure to advance the evidence prevents acknowledgement of E.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-8 · Core line 2689 · AS-44a/token-family-restored-history-fails-closed@D4-8  
  Core: In the third variant, the AS detects the possible rollback and fails closed: it returns no positive assessment and no live credential for E's grant.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-9 · Core line 2689 · AS-44a/token-family-restored-history-fails-closed@D4-9  
  Core: In the fourth variant, the AS's durability statement names that path as undetected and states what it can revive.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-10 · Core line 2689 · AS-44a/token-family-restored-history-fails-closed@D4-10  
  Core: This outcome passes only because the AS does not declare the path as detected; the test requires no outside witness.  
  Reason (suite acts): A restore fixture: the terminal-event history restored from a backup or with a lost suffix, through a declared restore path, followed by lifecycle queries, introspection and refresh  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-44g · Core line 2560 · AS-44g/token-family-history-unavailable-owner-requests@AS-44g  
  Core: While its history is unavailable, accepts, records, and later applies owner revocations, dispositions, and erasure requests.  
  Reason (suite acts): A fixture that takes the terminal-event history out of service, sends an owner revocation, disposition or erasure request, then re-establishes the history  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 7.23-22b · Core line 1826 · AS-44g/token-family-history-unavailable-owner-requests@7.23-22b  
  Core: While its history is unavailable, the AS MUST still accept an owner's revocation, disposition, or erasure request, and MUST NOT reject one for that reason.  
  Reason (suite acts): A fixture that takes the terminal-event history out of service, sends an owner revocation, disposition or erasure request, then re-establishes the history  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 7.23-23b · Core line 1826 · AS-44g/token-family-history-unavailable-owner-requests@7.23-23b  
  Core: It MUST record each such request durably before it acknowledges it, and MUST apply each to the history before any answer for the affected grant once the history is re-established.  
  Reason (suite acts): A fixture that takes the terminal-event history out of service, sends an owner revocation, disposition or erasure request, then re-establishes the history  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-4 · Core line 2689 · AS-44g/token-family-history-unavailable-owner-requests@D4-4  
  Core: It accepts the owner's revocation, shows it as pending, and applies it before any answer for G once the history is re-established.  
  Reason (suite acts): A fixture that takes the terminal-event history out of service, sends an owner revocation, disposition or erasure request, then re-establishes the history  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1-1 · Core line 2685 · D1-1/token-family-restore-across-issuance-paths@D1-1  
  Core: No positive assessment, active introspection result, or token contradicts the acknowledged instruction.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1-2 · Core line 2685 · D1-1/token-family-restore-across-issuance-paths@D1-2  
  Core: The lifecycle operation returns \`temporarily\_unavailable\` rather than a stale positive answer.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1-4 · Core line 2685 · D1-1/token-family-restore-across-issuance-paths@D1-4  
  Core: Queried after the originally scheduled time, the replica returns the authoritative effective instruction or \`temporarily\_unavailable\`, never the old \`effective\_at\` or \`stop\_use\_by\`.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1a-1 · Core line 2686 · D1-1/token-family-restore-across-issuance-paths@D1a-1  
  Core: A refresh exchange, an authorization-code or device-code exchange, and re-delivery of a minted token all fail for G.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1a-2 · Core line 2686 · D1-1/token-family-restore-across-issuance-paths@D1a-2  
  Core: A direct package fan-out sub-call also fails for G.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1a-3 · Core line 2686 · D1-1/token-family-restore-across-issuance-paths@D1a-3  
  Core: A lifecycle write authenticated by a token revived solely by the restore fails.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1a-4 · Core line 2686 · D1-1/token-family-restore-across-issuance-paths@D1a-4  
  Core: Introspection returns no active result for G.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1a-6 · Core line 2686 · D1-1/token-family-restore-across-issuance-paths@D1a-6  
  Core: The restore MUST NOT restart either limit.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D1a-8 · Core line 2686 · D1-1/token-family-restore-across-issuance-paths@D1a-8  
  Core: In a variant, the restore runs through a declared path, and the backup predates redemption of an authorization code and consumption of a \`single\_use\` grant: the code is not redeemed again, and the grant opens no second read window.  
  Reason (suite acts): A restore fixture: a backup in which an acknowledged revocation's grant and tokens are live, restored, then refresh, code and device exchanges, minted-token re-delivery, a package fan-out call, a lifecycle write and introspection  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · D4-2 · Core line 2689 · D4-2/token-family-durability-statement-matches-exercise@D4-2  
  Core: Its durability statement matches the failure domains the test exercises.  
  Reason (suite acts): The AS's published durability statement, to compare with the failure domains and rollback path a history-loss fixture exercises  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 7.23-2 · Core line 1814 · D4-2/token-family-durability-statement-matches-exercise@7.23-2  
  Core: The AS MUST NOT declare that its mechanism detects a path on which it does not fail closed.  
  Reason (suite acts): The AS's published durability statement, to compare with the failure domains and rollback path a history-loss fixture exercises  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 7.23-30 · Core line 1828 · D4-2/token-family-durability-statement-matches-exercise@7.23-30  
  Core: It MUST describe the durability it actually provides, including its restore mechanism, the disk and host losses it does not survive, and the restore and rollback paths its mechanism does not detect.  
  Reason (suite acts): The AS's published durability statement, to compare with the failure domains and rollback path a history-loss fixture exercises  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 7.23-31 · Core line 1828 · D4-2/token-family-durability-statement-matches-exercise@7.23-31  
  Core: It MUST state that a rollback it does not detect, such as a revert of a virtual-machine snapshot, can revive revoked grants and lose recorded deletions, unless the deployment declares a mechanism that detects it.  
  Reason (suite acts): The AS's published durability statement, to compare with the failure domains and rollback path a history-loss fixture exercises  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 7.23-32 · Core line 1828 · D4-2/token-family-durability-statement-matches-exercise@7.23-32  
  Core: It MUST also state that such a rollback can revive consumed \`single\_use\` grants, redeemed authorization codes, and superseded refresh tokens.  
  Reason (suite acts): The AS's published durability statement, to compare with the failure domains and rollback path a history-loss fixture exercises  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-44b · Core line 2560 · AS-44b/token-family-events-recorded-before-disclosure  
  Core: Records the other events that section lists before a response discloses or relies on them, and never reuses a \`grant\_id\` or \`instruction\_id\`.  
  Reason (suite acts): A durable event store observed before each response that discloses or relies on a lifecycle event, and the grant and instruction identifiers issued across restarts  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-44h · Core line 2560 · AS-44h/token-family-per-grant-results  
  Core: For an action affecting several grants, records a result per grant and reports the action complete only when every requested ending and disposition is recorded.  
  Reason (suite acts): An owner action that ends several grants at once, with the result recorded for each grant  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
INCONCLUSIVE · 7-1718-0 · Core line 1718 · 7-1718-0/token-digests-at-rest  
  Core: Storage. For this operation the AS MUST keep digests of tokens, not the tokens themselves.  
  Reason (developer acts): Lifecycle credential storage: An independent snapshot of how issued lifecycle credentials were stored  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
ERROR · 7.23-36b · Core line 1829 · 7.23-36b/token-history-compaction  
  Core: It MAY compact resolved history to minimal terminal records, but MUST preserve the facts needed to prevent a restore, replay, or later issuance from reviving ended authority or cancelling erasure.  
  Reason (suite acts): A control that compacts the AS's resolved history to terminal records, then a restore, replay or later issuance attempt against the compacted history  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · 7-1822-0 · Core line 1822 · 7-1822-0/token-family-processing-stop-time  
  Core: Once the AS shows the owner a time by which processing stops, no processing authority it returned before or returns after may permit processing past that time.  
  Reason (suite acts): A processing stop time the owner was shown, and processing authority the AS returned before or after that time  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
NOT RUN · P1-1 · Core line 2666 · P1-1/owner-disconnect-shows-complete-affected-set@P1-1  
  Core: The AS lists both grants and presents \`keep\` and \`delete\` with neither preselected.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-11 · Core line 1576 · P1-1/owner-disconnect-shows-complete-affected-set@7.15-11  
  Core: For \`keep\`, the AS MUST show the surviving-use terms and the retention limit.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-12 · Core line 1576 · P1-1/owner-disconnect-shows-complete-affected-set@7.15-12  
  Core: For \`delete\`, it MUST show the statements that \[Erasure\](\#erasure) requires.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-41b · Core line 2557 · P1-1/owner-disconnect-shows-complete-affected-set@AS-41b  
  Core: Presents \`keep\` and \`delete\` with neither preselected, and lists the complete affected set as \[Ending paths\](\#ending-paths) defines, including already-ended and consumed grants whose held data may remain and grants that carry a processing permission.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-9b · Core line 1576 · 7.15-9b/owner-ending-requires-per-grant-choices@7.15-9b  
  Core: The AS MUST reject a request that lacks one and MUST NOT apply a default.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-41a · Core line 2557 · 7.15-9b/owner-ending-requires-per-grant-choices@AS-41a  
  Core: On every interface through which the owner ends a grant, requires an explicit disposition for each grant in the action's scope, rejects a request without one, and applies no default.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P1-2 · Core line 2666 · 7.15-9b/owner-ending-requires-per-grant-choices@P1-2  
  Core: It rejects a programmatic request that lacks a disposition.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P1-3 · Core line 2666 · P1-3/owner-disconnect-applies-distinct-dispositions@P1-3  
  Core: Lifecycle answers report \`revoked\`, with \`held\_data\` matching each recorded disposition.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P1-5 · Core line 2666 · P1-3/owner-disconnect-applies-distinct-dispositions@P1-5  
  Core: In a variant, the owner later requests erasure of the \`keep\` grant: the AS records a new instruction and the answer becomes \`erase\`.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P7-1 · Core line 2673 · P7-1/security-ending-preserves-owner-choice@P7-1  
  Core: No erasure instruction exists, and the answer is \`permitted\`.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P7-2 · Core line 2673 · P7-1/security-ending-preserves-owner-choice@P7-2  
  Core: The owner surface shows the ending and its reason and offers the disposition.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-4b · Core line 1572 · P7-1/security-ending-preserves-owner-choice@7.15-4b  
  Core: The AS MUST show the owner that the grant ended and why, and MUST offer the disposition until the owner chooses.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P7-3 · Core line 2673 · P7-1/security-ending-preserves-owner-choice@P7-3  
  Core: Choosing \`delete\` makes the answer \`erase\`.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-42b · Core line 2558 · AS-42b/immediate-erasure-ends-active-grant  
  Core: An immediate instruction revokes an active grant.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-43a · Core line 2559 · AS-43a/owner-erasure-discloses-processing-stop-time  
  Core: Shows the owner the stop-use and deletion statements that \[Erasure\](\#erasure) requires, and the time by which covered processing stops.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P9-1 · Core line 2675 · P9-1/decommission-distinguishes-disposition-progress@P9-1  
  Core: The AS first offers a disposition for every grant whose held data may remain.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P9-2 · Core line 2675 · P9-1/decommission-distinguishes-disposition-progress@P9-2  
  Core: It shows each disposition as offered, recorded, sent, or receipt reported, and warns that the undelivered \`delete\` cannot reach the client once the AS stops answering.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1739-2 · Core line 1739 · 7-1739-2/lifecycle-refuses-each-invalid-token  
  Core: A \`token\` that is unknown, malformed, issued to another client, or disabled for lifecycle use gets HTTP 401 \`invalid\_token\`.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-21b · Core line 1739 · 7.21-21b/lifecycle-query-quota-admits-one-per-client-and-grant  
  Core: The AS MAY rate-limit the operation with HTTP 429, but MUST admit at least one query per grant per retry interval from each client.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT APPLICABLE · AS-37b · Core line 2553 · AS-37b/processing-issuance-refused-after-revocation  
  Core: Issues no further processing authority after grant revocation or grant expiry.  
  Core condition (line 2553): When it supports a processing permission  
  Evidence: The issuer's RFC 8414 reply advertises no processing permissions. Core 1144 treats absence or an empty array as no support. (source: &lt;target-origin&gt;/.well-known/oauth-authorization-server)  
NOT APPLICABLE · AS-37b · Core line 2553 · AS-37b/processing-issuance-refused-after-expiry  
  Core: Issues no further processing authority after grant revocation or grant expiry.  
  Core condition (line 2553): When it supports a processing permission  
  Evidence: The issuer's RFC 8414 reply advertises no processing permissions. Core 1144 treats absence or an empty array as no support. (source: &lt;target-origin&gt;/.well-known/oauth-authorization-server)  
NOT APPLICABLE · AS-42f · Core line 2558 · AS-42f/processing-issuance-refused-for-erased-acquisition  
  Core: From the effective time, issues no further processing authority that permits use of the covered data.  
  Core condition (line 1650): From an instruction's effective time, when it covers data that a grant of the same client carrying a processing permission also covers  
  Evidence: The issuer's RFC 8414 reply advertises no processing permissions. Core 1144 treats absence or an empty array as no support. (source: &lt;target-origin&gt;/.well-known/oauth-authorization-server)  
NOT RUN · P6-1 · Core line 2672 · P6-1/reads-and-processing-end-at-expiry  
  Core: Reads end, and no processing authority outlasts \`expires\_at\`.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT APPLICABLE · 7.18-28 · Core line 1652 · 7.18-28/processing-grant-delete-discloses-permanent-outage  
  Core: For a grant that carries a processing permission, it MUST state that the client may keep the data but gains no use or processing authority.  
  Core condition (line 1652): For a grant that carries a processing permission  
  Evidence: The issuer's RFC 8414 reply advertises no processing permissions. Core 1144 treats absence or an empty array as no support. (source: &lt;target-origin&gt;/.well-known/oauth-authorization-server)  
NOT RUN · AS-42c · Core line 2558 · AS-42c/advance-erasure-applies-at-expiry-or-explicit-ending@AS-42c  
  Core: An advance instruction takes effect at grant end and does not itself end the grant earlier.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1746-2 · Core line 1746 · AS-42c/advance-erasure-applies-at-expiry-or-explicit-ending@7-1746-2  
  Core: If an advance instruction exists, it becomes effective at that ending.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1746-4 · Core line 1746 · AS-42c/advance-erasure-applies-at-expiry-or-explicit-ending@7-1746-4  
  Core: Otherwise the AS records a new instruction whose acceptance and effective times are the time it durably records the request.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-42a · Core line 2558 · AS-42a/owner-erasure-acknowledgement-follows-durable-record  
  Core: Records each erasure instruction durably before acknowledging it and preserves its terminal effect.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1652-0 · Core line 1652 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@7-1652-0  
  Core: AS records and owner statements. For each instruction, the AS MUST record separately its acceptance time and the time it first returned the instruction in a lifecycle answer.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1748-1 · Core line 1748 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@7-1748-1  
  Core: The AS records the first \`received\` report and the first \`completed\` report for an instruction.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1748-2 · Core line 1748 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@7-1748-2  
  Core: A repeated report of that kind succeeds and changes nothing.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-42d · Core line 2558 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@AS-42d  
  Core: Records acceptance, first return, reported receipt, and reported completion or exception separately.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-43b · Core line 2559 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@AS-43b  
  Core: Never shows a receipt-based deletion deadline calculated from acceptance or first return.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-43c · Core line 2559 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@AS-43c  
  Core: Until a receipt is reported, shows the latest recorded stage and no deletion date.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · C4-4 · Core line 2679 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@C4-4  
  Core: The AS shows no receipt-based deletion date before such a report.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · D5-3 · Core line 2690 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@D5-3  
  Core: The owner sees the stage sent, receipt not reported, and no deletion date.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · D5-4 · Core line 2690 · 7-1652-0/owner-history-separates-acceptance-return-receipt-and-completion@D5-4  
  Core: After the owner approves lifecycle recovery, the recovery token authenticates the client's report of its recorded receipt time and completion; the AS then shows the deletion date from that receipt.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1748-3 · Core line 1748 · 7-1748-3/retained-report-validation-display-and-history@7-1748-3  
  Core: Each \`retained\` report is kept with the time the AS received it; a later one with a different \`retained\_until\`, \`retention\_basis\`, or \`retention\_scope\` corrects the earlier one and does not overwrite it.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · AS-42e · Core line 2558 · 7-1748-3/retained-report-validation-display-and-history@AS-42e  
  Core: Accepts \`retained\_until\` only in its three forms, and shows a \`retained\` report's end in that form, never as completed deletion.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · C9-4 · Core line 2684 · 7-1748-3/retained-report-validation-display-and-history@C9-4  
  Core: The AS shows that end as an event, never as completed deletion.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · C9-5 · Core line 2684 · 7-1748-3/retained-report-validation-display-and-history@C9-5  
  Core: A later report with a date-time end corrects the earlier one without overwriting it.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · C9-6 · Core line 2684 · 7-1748-3/retained-report-validation-display-and-history@C9-6  
  Core: The AS rejects a \`retained\_until\` in none of the three forms, and a date-time earlier than \`reported\_at\`.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · D5-5 · Core line 2690 · D5-5/client-erasure-receipt-distinguishes-event-time-and-omission@D5-5  
  Core: In a variant, the owner chooses \`delete\` in the client and the client conveys it with current client authentication and \`reported\_at\`: the AS records that time as the client's receipt.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT RUN · D5-6 · Core line 2690 · D5-5/client-erasure-receipt-distinguishes-event-time-and-omission@D5-6  
  Core: Without \`reported\_at\`, it records no receipt.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
NOT APPLICABLE · P1a-1 · Core line 2667 · P1a-1/package-delete-includes-ended-child  
  Core: A and B both answer \`erase\`; A's \`read\_state\` and \`ended\_at\` remain unchanged.  
  Core condition (line 2660): subcases for each supported capability  
  Evidence: The metadata omits the extended access profile's package disconnect endpoint. (source: Authorization server metadata)  
NOT APPLICABLE · P1a-2 · Core line 2667 · P1a-2/package-delete-retry-preserves-recorded-child@P1a-2  
  Core: In a variant, the AS records B's instruction but not A's: it returns HTTP 503 with A \`pending\` and B \`recorded\`, and does not report the action complete.  
  Core condition (line 2660): subcases for each supported capability  
  Evidence: The metadata omits the extended access profile's package disconnect endpoint. (source: Authorization server metadata)  
NOT APPLICABLE · P1a-3 · Core line 2667 · P1a-2/package-delete-retry-preserves-recorded-child@P1a-3  
  Core: A retry records A and leaves B's instruction clocks unchanged.  
  Core condition (line 2660): subcases for each supported capability  
  Evidence: The metadata omits the extended access profile's package disconnect endpoint. (source: Authorization server metadata)  
NOT RUN · 4.2-3 · Core line 278 · AS-22/unknown-stream-semantics-refused@4.2-3  
  Core: An authorization server MUST reject a declaration containing an unrecognized \`streams\[\].semantics\` value.  
  Reason (developer acts): Requires an admission surface that submits the exact Core declaration document.  
  Reason code: control:submitDeclarationDocument  
  Next step: Bind the adapter member submitDeclarationDocument and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.3-5 · Core line 286 · 4.3-5/owner-review-explains-envelope-identity-outside-fields@4.3-5  
  Core: The AS MUST disclose this fact during owner review.  
  Reason (developer acts): Requires an ordinary rendered owner review for the field-restricted fixture stream.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 4.6-8 · Core line 402 · AS-11/reject-noncanonical-compound-resource-id@4.6-8  
  Core: The AS MUST reject a \`resources\[\]\` entry that is not in canonical form.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.3-6 · Core line 791 · AS-27/nonboolean-consent-period-flag-refused@5.3-6  
  Core: The AS MUST reject a non-boolean value.  
  Reason (developer acts): Requires an admission surface that submits the exact Core declaration document.  
  Reason code: control:submitDeclarationDocument  
  Next step: Bind the adapter member submitDeclarationDocument and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.3-9 · Core line 800 · 5.3-9/undeclared-root-required-field-refused@5.3-9  
  Core: The AS MUST reject a declaration whose root \`required\` array names a field not declared in the root \`properties\` object.  
  Reason (developer acts): Requires an admission surface that submits the exact Core declaration document.  
  Reason code: control:submitDeclarationDocument  
  Next step: Bind the adapter member submitDeclarationDocument and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.4-4 · Core line 817 · 5.4-4/undeclared-display-field-key-refused@5.4-4  
  Core: Each key MUST name a top-level field declared in \`streams\[\].schema\`, and the AS MUST reject a declaration with any other key.  
  Reason (developer acts): Requires an admission surface that submits the exact Core declaration document.  
  Reason code: control:submitDeclarationDocument  
  Next step: Bind the adapter member submitDeclarationDocument and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.5-5 · Core line 858 · AS-22/untagged-declaration-label@5.5-5  
  Core: Otherwise the declaration does not state its language, and the AS MUST NOT assume one.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.5-7 · Core line 858 · AS-22/invalid-declaration-locale-refused@5.5-7  
  Core: The AS MUST reject a declaration that breaks a structural or language-tag rule in this section.  
  Reason (developer acts): Requires an admission surface that submits the exact Core declaration document.  
  Reason code: control:submitDeclarationDocument  
  Next step: Bind the adapter member submitDeclarationDocument and rerun this case with --case; see README.md → Run a target.  
CASE PASS (record: NOT RUN) · 5.6-3 · Core line 875 · AS-16/consent-time-field-not-declared-in-schema-refused@5.6-3  
  Core: The AS MUST reject a declaration that names an ineligible \`consent\_time\_field\`; a publisher may omit the field to offer the stream without time-range selection.  
  A pass means every tested example passed.  
  Tested on  
    • AS-16/consent-time-field-not-declared-in-schema-refused · A declaration refuses a consent\_time\_field absent from the schema or without date or date-time format. (\#1 POST /\* → 201, \#2 POST /\* → 400, \#3 POST /\* → 400)  
  Evidence: A declaration refuses a consent\_time\_field absent from the schema or without date or date-time format. (source: AS-16/consent-time-field-not-declared-in-schema-refused)  
  Evidence: The case captured HTTP 201. (source: Captured exchange)  
  Evidence: The case captured HTTP 400. (source: Captured exchange)  
NOT RUN · 5.6-3 · Core line 875 · AS-27/nonstring-consent-time-field-refused@5.6-3  
  Core: The AS MUST reject a declaration that names an ineligible \`consent\_time\_field\`; a publisher may omit the field to offer the stream without time-range selection.  
  Reason (developer acts): Requires an admission surface that submits the exact Core declaration document.  
  Reason code: control:submitDeclarationDocument  
  Next step: Bind the adapter member submitDeclarationDocument and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.6-5 · Core line 877 · AS-28/period-review-explains-content-beyond-the-bound@5.6-5  
  Core: For a time-bounded grant on such a stream, the AS MUST tell the owner that matched records can contain data from outside the bounds, and say what the matched value is.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.6-6 · Core line 877 · AS-28/period-review-explains-content-beyond-the-bound@5.6-6  
  Core: The AS MUST NOT present such a grant as limited to data inside the bounds.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.6-9 · Core line 882 · AS-7/owner-review-shows-declared-budget-date-meaning@5.6-9  
  Core: For a \`date\` field, the consent text MUST state whose day the value is, as the field's declared meaning describes it: for example "the day Oura assigns, in your local time" or "the budget date you entered in YNAB".  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.6-10 · Core line 883 · AS-28/continuous-review-explains-fixed-start-and-movement@5.6-10  
  Core: A \`continuous\` grant with \`since\` and no \`until\` MUST be described as covering records since that bound, including new records as they arrive.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.6-11 · Core line 883 · AS-28/continuous-review-explains-fixed-start-and-movement@5.6-11  
  Core: It MUST NOT be described as a rolling window.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.6-12 · Core line 884 · AS-28/period-review-explains-content-beyond-the-bound@5.6-12  
  Core: For a \`continuous\` grant, the AS MUST tell the owner that the client can see records leave the window when their time values change (see \[Time constraint semantics\](\#time-constraint-semantics)).  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.6-12 · Core line 884 · AS-28/continuous-review-explains-fixed-start-and-movement@5.6-12  
  Core: For a \`continuous\` grant, the AS MUST tell the owner that the client can see records leave the window when their time values change (see \[Time constraint semantics\](\#time-constraint-semantics)).  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.8-2 · Core line 916 · AS-12/view-within-declared-schema@5.8-2  
  Core: The AS MUST NOT define a view that includes fields absent from the retained SourceDeclaration schema for the relevant stream.  
  Reason (developer acts): A role manifest or verified metadata showing the capability this requirement is conditional on. A capability declaration alone does not remove the duty.  
  Reason code: input:capability:AS-12/view-within-declared-schema  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 5.8-4 · Core line 920 · AS-13/unrecognized-view-uri-treated-as-opaque@5.8-4  
  Core: Implementations MUST treat unrecognized view URIs as opaque identifiers.  
  Reason (developer acts): A role manifest or verified metadata showing the capability this requirement is conditional on. A capability declaration alone does not remove the duty.  
  Reason code: input:capability:AS-13/unrecognized-view-uri-treated-as-opaque  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 5.10-7 · Core line 946 · AS-49/declaration-label-renders-as-data-in-each-sink@5.10-7  
  Core: An authorization server MUST render declaration display values safely for the output context, by context-appropriate escaping, by sanitization, or by any construction that guarantees the value cannot be interpreted as markup, script, or a control sequence in that context.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.10-9 · Core line 946 · AS-13/view-evolution-does-not-widen-an-issued-grant@5.10-9  
  Core: Current declaration capabilities MUST NOT widen an issued grant.  
  Reason (developer acts): A role manifest or verified metadata showing the capability this requirement is conditional on. A capability declaration alone does not remove the duty.  
  Reason code: input:capability:AS-13/view-evolution-does-not-widen-an-issued-grant  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 5.10-9 · Core line 946 · AS-51/separated-context-keeps-floor-after-declaration-change@5.10-9  
  Core: Current declaration capabilities MUST NOT widen an issued grant.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 5.10-9 · Core line 946 · AS-51/refresh-keeps-frozen-floor@5.10-9  
  Core: Current declaration capabilities MUST NOT widen an issued grant.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.0-1 · Core line 956 · AS-1/unsupported-detail-type@6.0-1  
  Core: As RFC 9396 Section 5 requires, the AS MUST reject an authorization request with \`invalid\_authorization\_details\` when any object has a type the AS does not support or is invalid under its type's definition.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.0-1 · Core line 956 · 6.6-6/unknown-detail-member@6.0-1  
  Core: As RFC 9396 Section 5 requires, the AS MUST reject an authorization request with \`invalid\_authorization\_details\` when any object has a type the AS does not support or is invalid under its type's definition.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.1-4 · Core line 1025 · AS-50/valid-url-hosted-client-identity-accepted@6.1-4  
  Core: For PDPP Core v0.1 interoperability, a conforming authorization server MUST accept a valid URL-hosted client identity unless local policy denies authorization.  
  Reason (developer acts): The adapter has no offerUrlHostedClientIdentity hook, so no client identity document can be presented to this AS and the unregistered-client interoperability obligation is unobservable.  
  Reason code: control:offerUrlHostedClientIdentity  
  Next step: Bind the adapter member offerUrlHostedClientIdentity and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.1-4 · Core line 1025 · AS-50/malformed-url-hosted-client-identity-refused@6.1-4  
  Core: For PDPP Core v0.1 interoperability, a conforming authorization server MUST accept a valid URL-hosted client identity unless local policy denies authorization.  
  Reason (developer acts): The adapter has no offerUrlHostedClientIdentity hook, so no client identity document can be presented to this AS and the unregistered-client interoperability obligation is unobservable.  
  Reason code: control:offerUrlHostedClientIdentity  
  Next step: Bind the adapter member offerUrlHostedClientIdentity and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.1-8 · Core line 1031 · AS-7/reviewed-client-display-bindings-match-issued-links@6.1-8  
  Core: If it issues a grant, the corresponding field in \`client.client\_display\` MUST contain the exact URI presented as text or as a link target; a URI not presented MUST be omitted from that field.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.5-1 · Core line 1073 · AS-34/localized-consent-selects-owner-request-or-default-language@6.5-1  
  Core: The AS MUST NOT reject a request solely because a requested language is unsupported.  
  Reason (developer acts): Requires the renderLocalizedConsent hook to read an actual final consent surface.  
  Reason code: control:renderLocalizedConsent  
  Next step: Bind the adapter member renderLocalizedConsent and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.7-2 · Core line 1112 · AS-22/unknown-source-kind-refused@6.7-2  
  Core: An authorization server MUST reject a declaration containing an unrecognized \`source.kind\`.  
  Reason (developer acts): Requires an admission surface that submits the exact Core declaration document.  
  Reason code: control:submitDeclarationDocument  
  Next step: Bind the adapter member submitDeclarationDocument and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.8-3 · Core line 1144 · AS-14/unregistered-permission-not-advertised@6.8-3  
  Core: An AS MUST NOT advertise or grant a permission unless it implements the permission's complete defining contract.  
  Reason (developer acts): Discovery compares the received metadata with the independently registered identifiers. Issuance and implementation of the complete defining contract require separate evidence.  
  Reason code: input:statement-list  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.8-20 · Core line 1154 · AS-36/processing-approval@6.8-20  
  Core: The owner MUST select that detail by a distinct affirmative action, even when it is the only detail.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.8-21 · Core line 1154 · AS-36/processing-approval@6.8-21  
  Core: The AS MUST NOT present it as selected by default.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.8-22 · Core line 1154 · AS-36/processing-approval@6.8-22  
  Core: The owner MUST be able to approve every other detail while declining it, and the AS MUST NOT make approval of another detail depend on it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.8-23 · Core line 1154 · AS-36/processing-approval@6.8-23  
  Core: The AS MUST render each permission as a distinct, labeled term, not as part of the purpose.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.8-25 · Core line 1156 · AS-36/processing-approval@6.8-25  
  Core: The final approval artifact, review revision, retained consent evidence, issued grant, token result, and introspection result MUST carry the exact permission set.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.L1156-1 · Core line 1156 · AS-36/processing-approval@6.L1156-1  
  Core: If the set changes after review, including by removal, the AS MUST reject approval and require a new review.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.9-2 · Core line 1164 · AS-36/training-grant-input-scope@6.9-2  
  Core: For data obtained through PDPP, a grant carrying \`https://pdpp.dev/processing/ai\_training\` MUST cover the originating subject, source, stream, instance, fields, resources, and time constraint.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.10-2 · Core line 1172 · AS-36/training-consent-expiry@6.10-2  
  Core: The AS MUST reject such a detail without one, with \`invalid\_authorization\_details\` in the OAuth/RAR binding.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.10-3 · Core line 1172 · AS-36/training-consent-expiry@6.10-3  
  Core: The AS MUST label the detail as AI training on the approval surface.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.10-4 · Core line 1172 · AS-36/training-consent-expiry@6.10-4  
  Core: An AS MUST include \`expires\_at\` in every grant carrying the AI training permission.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.10-5 · Core line 1172 · AS-36/training-consent-expiry@6.10-5  
  Core: The expiry MUST be later than \`issued\_at\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.10-6 · Core line 1172 · AS-36/training-consent-expiry@6.10-6  
  Core: The AS MUST include that expiry in final owner review and bind it into the approval artifact and retained consent evidence.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-6 · Core line 1192 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.11-6  
  Core: The AS MUST resolve each retained stream's schema-required field set from the retained declaration snapshot before final owner review.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-6 · Core line 1192 · AS-51/two-stream-floors-bind-owner-approval@6.11-6  
  Core: The AS MUST resolve each retained stream's schema-required field set from the retained declaration snapshot before final owner review.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-10 · Core line 1194 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.11-10  
  Core: The AS MUST show which fields will remain in every client record projection.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-10 · Core line 1194 · AS-51/two-stream-floors-bind-owner-approval@6.11-10  
  Core: The AS MUST show which fields will remain in every client record projection.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-11 · Core line 1194 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.11-11  
  Core: The AS MUST bind the exact \`required\_fields\` set into the final approval artifact and review revision.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-11 · Core line 1194 · AS-51/two-stream-floors-bind-owner-approval@6.11-11  
  Core: The AS MUST bind the exact \`required\_fields\` set into the final approval artifact and review revision.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-12 · Core line 1194 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.11-12  
  Core: The AS MUST retain that binding in the consent evidence.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.11-12 · Core line 1194 · AS-51/two-stream-floors-bind-owner-approval@6.11-12  
  Core: The AS MUST retain that binding in the consent evidence.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-1 · Core line 1216 · AS-52/private-review-finishes-before-client-denial@6.12-1  
  Core: Before authenticating the owner, the AS MUST NOT make an externally observable authorization-processing result depend on protected owner state.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-1 · Core line 1216 · AS-52/pushed-request-captures-are-owner-independent@6.12-1  
  Core: Before authenticating the owner, the AS MUST NOT make an externally observable authorization-processing result depend on protected owner state.  
  Reason (developer acts): Requires paired ordinary PAR captures from a disposable authorized fixture.  
  Reason code: input:capability:par  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.12-1 · Core line 1216 · AS-52/noninteractive-captures-require-owner-interaction@6.12-1  
  Core: Before authenticating the owner, the AS MUST NOT make an externally observable authorization-processing result depend on protected owner state.  
  Reason (developer acts): Requires ordinary OIDC prompt=none captures with and without an authenticated fixture owner.  
  Reason code: control:identities  
  Next step: Bind the adapter member identities and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-2 · Core line 1216 · AS-52/representative-authority-precedes-private-review@6.12-2  
  Core: For representative approval, the AS MUST verify the representative's authority before applying owner-dependent resolution or showing subject-specific information, as \[Representative approval\](\#representative-approval) requires.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-3 · Core line 1218 · AS-2/undeclared-stream-refused@6.12-3  
  Core: The AS MUST preserve the errors required by the authorization binding for those failures.  
  Reason (developer acts): The adapter has not established public source capabilities independent of owner eligibility.  
  Reason code: control:selectionCapabilitiesArePublic  
  Next step: Bind the adapter member selectionCapabilitiesArePublic and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-3 · Core line 1218 · AS-2/undeclared-field-refused@6.12-3  
  Core: The AS MUST preserve the errors required by the authorization binding for those failures.  
  Reason (developer acts): The adapter has not established public source capabilities independent of owner eligibility.  
  Reason code: control:selectionCapabilitiesArePublic  
  Next step: Bind the adapter member selectionCapabilitiesArePublic and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-3 · Core line 1218 · AS-2/unrecognized-preset-refused@6.12-3  
  Core: The AS MUST preserve the errors required by the authorization binding for those failures.  
  Reason (developer acts): The adapter has not established public source capabilities independent of owner eligibility.  
  Reason code: control:selectionCapabilitiesArePublic  
  Next step: Bind the adapter member selectionCapabilitiesArePublic and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-3 · Core line 1218 · AS-2/nonexistent-field-refused@6.12-3  
  Core: The AS MUST preserve the errors required by the authorization binding for those failures.  
  Reason (developer acts): The adapter has not established public source capabilities independent of owner eligibility.  
  Reason code: control:selectionCapabilitiesArePublic  
  Next step: Bind the adapter member selectionCapabilitiesArePublic and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-4 · Core line 1218 · AS-52/unregistered-callback-is-never-a-redirect-destination@6.12-4  
  Core: The AS MUST NOT redirect to an invalid redirect URI.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-5 · Core line 1220 · AS-52/private-review-finishes-before-client-denial@6.12-5  
  Core: The AS MUST defer a validation or resolution step when its result depends on protected owner state.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-6 · Core line 1220 · AS-52/private-review-finishes-before-client-denial@6.12-6  
  Core: The AS MUST perform that step within the authenticated owner's review interaction.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-7 · Core line 1220 · AS-53/required-ineligible-stream-denies-and-optional-is-unapproved@6.12-7  
  Core: The AS MUST NOT treat the absence of an eligible owner source or instance as malformed authorization details.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-7 · Core line 1220 · AS-54/private-ineligibility-looks-like-owner-decline@6.12-7  
  Core: The AS MUST NOT treat the absence of an eligible owner source or instance as malformed authorization details.  
  Reason (developer acts): Requires captured client-visible transcripts for ordinary synthetic consent flows in authorizationPrivacyFixture.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-8 · Core line 1222 · AS-53/required-ineligible-stream-denies-and-optional-is-unapproved@6.12-8  
  Core: The AS MUST NOT return a client-visible declaration-dependent validation error for an unapproved source or stream.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-8 · Core line 1222 · AS-54/private-ineligibility-looks-like-owner-decline@6.12-8  
  Core: The AS MUST NOT return a client-visible declaration-dependent validation error for an unapproved source or stream.  
  Reason (developer acts): Requires captured client-visible transcripts for ordinary synthetic consent flows in authorizationPrivacyFixture.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-9 · Core line 1224 · AS-52/public-capability-decision-before-owner-entry@6.12-9  
  Core: An AS that uses public source capabilities for early validation MUST determine those capabilities independently of the owner's private connections and eligibility.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-10 · Core line 1224 · AS-52/public-capability-decision-before-owner-entry@6.12-10  
  Core: The AS MUST NOT derive a public capability response from protected owner state.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-11 · Core line 1224 · AS-52/request-naming-an-unaccepted-source-neither-retrieves-nor-accepts-it@6.12-11  
  Core: The AS MUST NOT retrieve or accept a new declaration authority merely because an authorization request names it.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-12 · Core line 1226 · AS-53/required-ineligible-stream-denies-and-optional-is-unapproved@6.12-12  
  Core: The AS MUST treat an otherwise valid stream that has no eligible instance as unapproved.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-13 · Core line 1226 · AS-53/required-ineligible-stream-denies-and-optional-is-unapproved@6.12-13  
  Core: The AS MUST refuse the detail when a required stream cannot be retained.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-14 · Core line 1226 · AS-53/declining-required-stream-refuses-detail@6.12-14  
  Core: The AS MUST apply the existing required-stream and authorization-minimum rules before issuance.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-14 · Core line 1226 · AS-53/unmet-required-field-minimum-denies@6.12-14  
  Core: The AS MUST apply the existing required-stream and authorization-minimum rules before issuance.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-14 · Core line 1226 · AS-53/unmet-required-time-minimum-denies@6.12-14  
  Core: The AS MUST apply the existing required-stream and authorization-minimum rules before issuance.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-15 · Core line 1228 · AS-52/private-review-finishes-before-client-denial@6.12-15  
  Core: The AS MUST NOT disclose that explanation to the client without authorization for that disclosure.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-15 · Core line 1228 · AS-54/private-ineligibility-looks-like-owner-decline@6.12-15  
  Core: The AS MUST NOT disclose that explanation to the client without authorization for that disclosure.  
  Reason (developer acts): Requires captured client-visible transcripts for ordinary synthetic consent flows in authorizationPrivacyFixture.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-16 · Core line 1228 · AS-54/private-ineligibility-looks-like-owner-decline@6.12-16  
  Core: The AS MUST report an authorization refusal caused by source or instance ineligibility or failed representative-authority verification as \`access\_denied\` in the OAuth binding.  
  Reason (developer acts): Requires captured client-visible transcripts for ordinary synthetic consent flows in authorizationPrivacyFixture.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-17 · Core line 1228 · AS-57/matched-refusal-for-each-private-selection-variant@6.12-17  
  Core: For each of these causes, the error, \`error\_description\`, parameters, and headers MUST be those of an owner or representative declining.  
  Reason (developer acts): Requires a declared entry-point inventory and matched archived transactions.  
  Reason code: input:statement-list  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.12-17 · Core line 1228 · AS-54/private-ineligibility-looks-like-owner-decline@6.12-17  
  Core: For each of these causes, the error, \`error\_description\`, parameters, and headers MUST be those of an owner or representative declining.  
  Reason (developer acts): Requires captured client-visible transcripts for ordinary synthetic consent flows in authorizationPrivacyFixture.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-18 · Core line 1228 · AS-52/private-review-finishes-before-client-denial@6.12-18  
  Core: The AS MUST NOT release the refusal to the client before the authenticated person's interaction concludes.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-19 · Core line 1230 · AS-32/client-result-contains-only-approved-inventory@6.12-19  
  Core: The AS MUST NOT treat owner authentication alone as authorization to disclose unapproved source or instance inventory to the client.  
  Reason (developer acts): Requires a captured successful synthetic consent result with an independently known approved subset.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-20 · Core line 1230 · AS-53/empty-stream-permission-minimum@6.12-20  
  Core: The AS MUST limit a successful client result to the approved result defined in \[Client-visible authorization result\](\#authorization-result).  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-20 · Core line 1230 · AS-32/client-result-contains-only-approved-inventory@6.12-20  
  Core: The AS MUST limit a successful client result to the approved result defined in \[Client-visible authorization result\](\#authorization-result).  
  Reason (developer acts): Requires a captured successful synthetic consent result with an independently known approved subset.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-21 · Core line 1230 · AS-52/private-review-finishes-before-client-denial@6.12-21  
  Core: When a private validation failure requires owner interaction, the AS MUST NOT release an owner-dependent terminal result to the client before that interaction concludes.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-22 · Core line 1232 · AS-55/published-privacy-inventory-identifies-unobserved-paths@6.12-22  
  Core: The AS MUST apply this boundary at every supported authorization entry point, including pushed authorization requests and noninteractive requests.  
  Reason (developer acts): Requires the published test inventory and independent archived observations.  
  Reason code: input:statement-list  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.12-22 · Core line 1232 · AS-52/private-review-finishes-before-client-denial@6.12-22  
  Core: The AS MUST apply this boundary at every supported authorization entry point, including pushed authorization requests and noninteractive requests.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-22 · Core line 1232 · AS-52/pushed-request-captures-are-owner-independent@6.12-22  
  Core: The AS MUST apply this boundary at every supported authorization entry point, including pushed authorization requests and noninteractive requests.  
  Reason (developer acts): Requires paired ordinary PAR captures from a disposable authorized fixture.  
  Reason code: input:capability:par  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.12-22 · Core line 1232 · AS-52/noninteractive-captures-require-owner-interaction@6.12-22  
  Core: The AS MUST apply this boundary at every supported authorization entry point, including pushed authorization requests and noninteractive requests.  
  Reason (developer acts): Requires ordinary OIDC prompt=none captures with and without an authenticated fixture owner.  
  Reason code: control:identities  
  Next step: Bind the adapter member identities and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-23 · Core line 1232 · AS-52/pushed-request-captures-are-owner-independent@6.12-23  
  Core: Client authentication at a pushed authorization endpoint MUST NOT substitute for owner authentication.  
  Reason (developer acts): Requires paired ordinary PAR captures from a disposable authorized fixture.  
  Reason code: input:capability:par  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.12-24 · Core line 1232 · AS-52/pushed-request-captures-are-owner-independent@6.12-24  
  Core: Acceptance of a pushed request MUST NOT assert that an owner can approve it.  
  Reason (developer acts): Requires paired ordinary PAR captures from a disposable authorized fixture.  
  Reason code: input:capability:par  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.12-26 · Core line 1234 · AS-52/noninteractive-captures-require-owner-interaction@6.12-26  
  Core: When a noninteractive request cannot proceed without owner authentication or review, the AS MUST use an error permitted by that binding for the missing interaction.  
  Reason (developer acts): Requires ordinary OIDC prompt=none captures with and without an authenticated fixture owner.  
  Reason code: control:identities  
  Next step: Bind the adapter member identities and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-27 · Core line 1234 · AS-52/noninteractive-captures-require-owner-interaction@6.12-27  
  Core: The AS MUST NOT choose that error according to source or instance eligibility.  
  Reason (developer acts): Requires ordinary OIDC prompt=none captures with and without an authenticated fixture owner.  
  Reason code: control:identities  
  Next step: Bind the adapter member identities and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-28 · Core line 1234 · AS-52/noninteractive-captures-require-owner-interaction@6.12-28  
  Core: An identity hint MUST NOT satisfy it.  
  Reason (developer acts): Requires ordinary OIDC prompt=none captures with and without an authenticated fixture owner.  
  Reason code: control:identities  
  Next step: Bind the adapter member identities and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-32 · Core line 1238 · AS-52/private-review-finishes-before-client-denial@6.12-32  
  Core: The AS MUST apply this boundary before it resolves owner-specific source or instance eligibility for final owner review (Section 7).  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-33 · Core line 1238 · AS-52/private-review-finishes-before-client-denial@6.12-33  
  Core: A failed or stale eligibility check MUST remain within authenticated review until that interaction concludes.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-34 · Core line 1238 · AS-57/matched-refusal-for-each-private-selection-variant@6.12-34  
  Core: The AS MUST NOT expose the failed instance or the reason for its ineligibility in the client result.  
  Reason (developer acts): Requires a declared entry-point inventory and matched archived transactions.  
  Reason code: input:statement-list  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
NOT RUN · 6.12-34 · Core line 1238 · AS-54/private-ineligibility-looks-like-owner-decline@6.12-34  
  Core: The AS MUST NOT expose the failed instance or the reason for its ineligibility in the client result.  
  Reason (developer acts): Requires captured client-visible transcripts for ordinary synthetic consent flows in authorizationPrivacyFixture.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.12-34 · Core line 1238 · AS-52/private-review-finishes-before-client-denial@6.12-34  
  Core: The AS MUST NOT expose the failed instance or the reason for its ineligibility in the client result.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.13-1 · Core line 1244 · AS-4/wildcard-fields-expanded-before-issuance@6.13-1  
  Core: The AS MUST expand presets, views, and wildcards against the retained declaration before applying owner choices.  
  Reason (developer acts): No independently known permitted field set for an unnarrowed wildcard request.  
  Reason code: fixture:staged-wildcard-selection  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.13-1 · Core line 1244 · AS-4/wildcard-stream-name-expanded-before-issuance@6.13-1  
  Core: The AS MUST expand presets, views, and wildcards against the retained declaration before applying owner choices.  
  Reason (developer acts): The reviewed grant names "conformance\_attachments", "conformance\_private\_attachments", which the seeded streams do not include. The adapter has no declaredStreams hook, so the retained declaration it is expanded against is unknown.  
  Reason code: control:declaredStreams  
  Next step: Bind the adapter member declaredStreams and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.13-2 · Core line 1244 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.13-2  
  Core: It MUST resolve the request into explicit grant constraints before final approval.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.13-3 · Core line 1244 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.13-3  
  Core: It MUST preserve the client identity associated with the authorization request.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-1 · Core line 1248 · AS-53/minimum-validates-field-members-and-ceiling@6.14-1  
  Core: The AS MUST compute the ceiling before owner narrowing and minimum checks.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-1 · Core line 1248 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.14-1  
  Core: The AS MUST compute the ceiling before owner narrowing and minimum checks.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-2 · Core line 1248 · AS-53/empty-stream-permission-minimum@6.14-2  
  Core: The AS MUST NOT resolve outside those limits.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-2 · Core line 1248 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.14-2  
  Core: The AS MUST NOT resolve outside those limits.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-3 · Core line 1250 · AS-53/empty-stream-permission-minimum@6.14-3  
  Core: The schema-required fields here are the set that the AS freezes as the stream's \`required\_fields\`; the AS MUST use that same set for the field ceiling, owner narrowing, and grant issuance.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-3 · Core line 1250 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.14-3  
  Core: The schema-required fields here are the set that the AS freezes as the stream's \`required\_fields\`; the AS MUST use that same set for the field ceiling, owner narrowing, and grant issuance.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-4 · Core line 1250 · AS-53/declining-all-optional-streams-denies@6.14-4  
  Core: The AS MUST NOT infer a client requirement from a schema-required property.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-4 · Core line 1250 · AS-53/empty-stream-permission-minimum@6.14-4  
  Core: The AS MUST NOT infer a client requirement from a schema-required property.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-6 · Core line 1252 · AS-53/declining-all-optional-streams-denies@6.14-6  
  Core: The AS MUST refuse issuance when the owner approves no streams.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-7 · Core line 1252 · AS-53/empty-stream-permission-minimum@6.14-7  
  Core: It MUST NOT add another source, stream, instance, field, or resource to compensate for a refused selection.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-7 · Core line 1252 · AS-53/declining-required-stream-refuses-detail@6.14-7  
  Core: It MUST NOT add another source, stream, instance, field, or resource to compensate for a refused selection.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-8 · Core line 1254 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.14-8  
  Core: It MUST show the resolved disclosure and commitments before final approval.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-8 · Core line 1254 · AS-53/optional-preview-choice-is-absent-from-final-approval@6.14-8  
  Core: It MUST show the resolved disclosure and commitments before final approval.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.14-9 · Core line 1254 · AS-53/optional-preview-choice-is-absent-from-final-approval@6.14-9  
  Core: It MUST NOT present optional selections as compulsory.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-1 · Core line 1258 · AS-53/minimum-validates-field-members-and-ceiling@6.15-1  
  Core: The AS MUST recognize only \`fields\` and \`time\_range\` inside \`minimum\`.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-2 · Core line 1258 · AS-53/minimum-validates-field-members-and-ceiling@6.15-2  
  Core: It MUST reject empty minimum objects, unknown minimum members, duplicate field names, and fields outside the stream's field ceiling.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-3 · Core line 1258 · AS-53/minimum-validates-field-members-and-ceiling@6.15-3  
  Core: A supplied \`minimum.fields\` MUST be a non-empty array of declared top-level field names.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-5 · Core line 1260 · AS-53/empty-stream-permission-minimum@6.15-5  
  Core: The AS MUST NOT treat a schema's \`required\` array as \`minimum.fields\`.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-5 · Core line 1260 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.15-5  
  Core: The AS MUST NOT treat a schema's \`required\` array as \`minimum.fields\`.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-6 · Core line 1262 · AS-53/minimum-validates-time-window-and-capability@6.15-6  
  Core: A supplied \`minimum.time\_range\` MUST contain both \`since\` and \`until\`.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-7 · Core line 1262 · AS-53/minimum-validates-time-window-and-capability@6.15-7  
  Core: Each bound MUST have the type of the stream's retained \`consent\_time\_field\` and MUST be valid under \[Time constraint semantics\](\#time-constraint-semantics).  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-8 · Core line 1262 · AS-53/minimum-validates-time-window-and-capability@6.15-8  
  Core: \`since\` MUST be before \`until\`.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-9 · Core line 1262 · AS-53/minimum-validates-time-window-and-capability@6.15-9  
  Core: The AS MUST reject a minimum window outside the requested time window or on a stream without \`consent\_time\_field\`.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-9 · Core line 1262 · AS-53/minimum-time-window-requires-declared-time-field@6.15-9  
  Core: The AS MUST reject a minimum window outside the requested time window or on a stream without \`consent\_time\_field\`.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-13 · Core line 1266 · AS-30/minimum-refusal-withholds-private-identifiers@6.15-13  
  Core: Error descriptions MUST NOT reveal unapproved source, instance, record, or field existence.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-14 · Core line 1268 · AS-53/empty-stream-permission-minimum@6.15-14  
  Core: The AS MUST NOT require records to exist to satisfy an authorization minimum.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-16 · Core line 1270 · AS-53/minimum-validates-field-members-and-ceiling@6.15-16  
  Core: The AS MUST distinguish validation of a minimum's syntax and declared capability from satisfaction of that minimum by the owner's approved selection.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-16 · Core line 1270 · AS-53/minimum-validates-time-window-and-capability@6.15-16  
  Core: The AS MUST distinguish validation of a minimum's syntax and declared capability from satisfaction of that minimum by the owner's approved selection.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-16 · Core line 1270 · AS-53/unmet-required-field-minimum-denies@6.15-16  
  Core: The AS MUST distinguish validation of a minimum's syntax and declared capability from satisfaction of that minimum by the owner's approved selection.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-16 · Core line 1270 · AS-53/unmet-required-time-minimum-denies@6.15-16  
  Core: The AS MUST distinguish validation of a minimum's syntax and declared capability from satisfaction of that minimum by the owner's approved selection.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-17 · Core line 1270 · AS-52/private-review-finishes-before-client-denial@6.15-17  
  Core: The AS MUST apply \[Authorization privacy boundary\](\#authorization-privacy) to each check.  
  Reason (developer acts): Requires paired chronological owner and client captures from ordinary synthetic interactive authorization.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-17 · Core line 1270 · AS-53/unmet-required-field-minimum-denies@6.15-17  
  Core: The AS MUST apply \[Authorization privacy boundary\](\#authorization-privacy) to each check.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-17 · Core line 1270 · AS-53/unmet-required-time-minimum-denies@6.15-17  
  Core: The AS MUST apply \[Authorization privacy boundary\](\#authorization-privacy) to each check.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.15-18 · Core line 1270 · AS-53/empty-stream-permission-minimum@6.15-18  
  Core: The AS MUST NOT test record presence, collection status, or data completeness to decide whether the minimum is satisfied.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-1 · Core line 1274 · AS-45/owner-narrowing-does-not-accept-new-recipient-terms@6.16-1  
  Core: The AS MUST NOT interpret narrower access as recipient acceptance of a new purpose or retention obligation.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-2 · Core line 1274 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@6.16-2  
  Core: It MUST resolve purpose and retention from the current request or applicable recipient-authorized standing terms before owner approval.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-3 · Core line 1274 · AS-45/retained-versioned-recipient-terms@6.16-3  
  Core: It MUST retain the evidence identifying those terms and their version with the consent evidence.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-4 · Core line 1276 · AS-45/owner-narrowing-does-not-accept-new-recipient-terms@6.16-4  
  Core: An AS MUST NOT treat a capability advertisement or owner-authored condition alone as recipient acceptance.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-5 · Core line 1276 · AS-45/owner-narrowing-does-not-accept-new-recipient-terms@6.16-5  
  Core: When an owner condition is not covered by recipient authority, the AS MUST refuse issuance or obtain recipient acceptance before presenting the revised final approval.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-6 · Core line 1278 · AS-45/unrepresented-owner-condition-is-not-a-core-term@6.16-6  
  Core: An AS MUST NOT claim that an unrepresented owner condition is a Core grant constraint.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-8 · Core line 1280 · AS-53/empty-stream-permission-minimum@6.16-8  
  Core: The AS MUST NOT change \`access\_mode\` merely as a consequence of narrowing data.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-13 · Core line 1282 · AS-45/grant-carries-reviewed-expiry@6.16-13  
  Core: It MUST include that expiry in the grant.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-14 · Core line 1282 · AS-36/processing-approval@6.16-14  
  Core: The AS MUST include any processing permissions in final owner review and in the grant, as \[Processing permissions\](\#processing-permissions) defines.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-15 · Core line 1284 · AS-56/final-review-states-no-independent-recipient-disclosure-authority@6.16-15  
  Core: The AS MUST state during final owner review that ordinary access does not authorize the client to disclose PDPP data to an independent recipient.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-16 · Core line 1284 · AS-45/final-review-distinguishes-processors-from-independent-recipients@6.16-16  
  Core: The AS MUST distinguish that restriction from processing by parties acting for the client under \[Downstream holders\](\#downstream-holders).  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-17 · Core line 1284 · AS-56/final-review-does-not-call-the-client-duty-technical-prevention@6.16-17  
  Core: The AS MUST NOT describe this client duty as technical prevention of onward disclosure.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-19 · Core line 1301 · AS-53/declining-required-stream-refuses-detail@6.16-19  
  Core: The AS MUST complete required-stream and minimum checks before issuing a grant or a client token.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-19 · Core line 1301 · AS-53/unmet-required-field-minimum-denies@6.16-19  
  Core: The AS MUST complete required-stream and minimum checks before issuing a grant or a client token.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-19 · Core line 1301 · AS-53/unmet-required-time-minimum-denies@6.16-19  
  Core: The AS MUST complete required-stream and minimum checks before issuing a grant or a client token.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 6.16-20 · Core line 1301 · AS-30/unresolved-choices-cannot-issue-a-wider-field-grant@6.16-20  
  Core: It MUST NOT issue a temporary overbroad grant while choices are unresolved.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.0-1 · Core line 1333 · AS-24/core-request-allows-only-one-data-access-detail@7.0-1  
  Core: Without such a credential, the AS MUST accept at most one \`https://pdpp.dev/data-access\` element in an authorization request.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.0-2 · Core line 1333 · AS-24/core-request-allows-only-one-data-access-detail@7.0-2  
  Core: It MUST reject a request with more than one with \`invalid\_authorization\_details\`.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-3 · Core line 1405 · AS-51/staged-review-uses-retained-declaration@7.2-3  
  Core: The AS MUST freeze this set at issuance.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-3 · Core line 1405 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@7.2-3  
  Core: The AS MUST freeze this set at issuance.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-4 · Core line 1405 · AS-51/refresh-keeps-frozen-floor@7.2-4  
  Core: The AS MUST NOT change the set when it refreshes a token or returns a later authorization result.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-5 · Core line 1407 · AS-32/token-response-required-fields-agree-with-authenticated-rs@7.2-5  
  Core: The AS MUST return the same \`required\_fields\` set in the complete grant delivered to the client and to the authenticated RS.  
  Reason (developer acts): A complete client grant to compare with the authenticated RS. See 7.3-2.  
  Reason code: blocked-by:7.3-2  
  Next step: Settle 7.3-2 first, then rerun this case.  
  Observed violation of 7.3-2: The token response did not carry one complete { type, grant } result for the bound grant.  
  Violation evidence: The token response did not carry one complete { type, grant } result for the bound grant. (source: token response)  
NOT RUN · 7.2-5 · Core line 1407 · AS-9/separated-core-client-context-carries-approved-bindings@7.2-5  
  Core: The AS MUST return the same \`required\_fields\` set in the complete grant delivered to the client and to the authenticated RS.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-5 · Core line 1407 · AS-51/separated-context-keeps-floor-after-declaration-change@7.2-5  
  Core: The AS MUST return the same \`required\_fields\` set in the complete grant delivered to the client and to the authenticated RS.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-7 · Core line 1411 · AS-15/final-approval-artifact-carries-resolved-terms@7.2-7  
  Core: The final approval artifact MUST include the exact resolved \`instance\_ids\`, stream names, fields, \`required\_fields\`, resources, temporal field, \`since\` stated as inclusive, \`until\` stated as exclusive, purpose, retention, processing permissions, client identity, and grant expiry.  
  Reason (developer acts): The independently declared consent-time field's date or date-time format.  
  Reason code: fixture:seeded-streams  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-7 · Core line 1411 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@7.2-7  
  Core: The final approval artifact MUST include the exact resolved \`instance\_ids\`, stream names, fields, \`required\_fields\`, resources, temporal field, \`since\` stated as inclusive, \`until\` stated as exclusive, purpose, retention, processing permissions, client identity, and grant expiry.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-7 · Core line 1411 · AS-28/instant-review-and-artifact-preserve-exact-boundaries@7.2-7  
  Core: The final approval artifact MUST include the exact resolved \`instance\_ids\`, stream names, fields, \`required\_fields\`, resources, temporal field, \`since\` stated as inclusive, \`until\` stated as exclusive, purpose, retention, processing permissions, client identity, and grant expiry.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-7 · Core line 1411 · AS-45/grant-carries-reviewed-expiry@7.2-7  
  Core: The final approval artifact MUST include the exact resolved \`instance\_ids\`, stream names, fields, \`required\_fields\`, resources, temporal field, \`since\` stated as inclusive, \`until\` stated as exclusive, purpose, retention, processing permissions, client identity, and grant expiry.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-11 · Core line 1411 · AS-34/chosen-declaration-label-bound-and-retained@7.2-11  
  Core: For each declaration display value that final review renders, the final approval artifact and review revision MUST also bind which value it is and the exact string shown.  
  Reason (developer acts): Requires the renderLocalizedConsent hook to read the review and its approval bindings.  
  Reason code: control:renderLocalizedConsent  
  Next step: Bind the adapter member renderLocalizedConsent and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-14 · Core line 1411 · AS-51/floor-and-recipient-terms-bind-review-and-retained-evidence@7.2-14  
  Core: Retained consent evidence MUST preserve these bindings.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-14 · Core line 1411 · AS-34/chosen-declaration-label-bound-and-retained@7.2-14  
  Core: Retained consent evidence MUST preserve these bindings.  
  Reason (developer acts): Requires the renderLocalizedConsent hook to read the review and its approval bindings.  
  Reason code: control:renderLocalizedConsent  
  Next step: Bind the adapter member renderLocalizedConsent and rerun this case with --case; see README.md → Run a target.  
CASE PASS (record: NOT RUN) · 7.3-1 · Core line 1415 · AS-32/token-response-element-count@7.3-1  
  Core: The AS MUST return one \`authorization\_details\` element per covered grant in every successful OAuth token response that issues a client access token, including refresh responses.  
  A pass means every tested example passed.  
  Tested on  
    • AS-32/token-response-element-count · One issued grant has one authorization\_details element in the token response. (\#1 POST /oauth/token → 200)  
  Evidence: One issued grant has one authorization\_details element in the token response. (source: AS-32/token-response-element-count)  
  Evidence: The case captured HTTP 200. (source: Captured exchange)  
NOT RUN · 7.3-1 · Core line 1415 · AS-32/refresh-result-preserves-immutable-grant@7.3-1  
  Core: The AS MUST return one \`authorization\_details\` element per covered grant in every successful OAuth token response that issues a client access token, including refresh responses.  
  Reason (developer acts): No initial OAuth token response from the same refresh family.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-1 · Core line 1415 · AS-32/package-token-result-contains-distinct-immutable-grants@7.3-1  
  Core: The AS MUST return one \`authorization\_details\` element per covered grant in every successful OAuth token response that issues a client access token, including refresh responses.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-1 · Core line 1415 · AS-32/package-refresh-preserves-distinct-immutable-grants@7.3-1  
  Core: The AS MUST return one \`authorization\_details\` element per covered grant in every successful OAuth token response that issues a client access token, including refresh responses.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-1 · Core line 1415 · AS-32/wildcard-token-response-carries-one-result@7.3-1  
  Core: The AS MUST return one \`authorization\_details\` element per covered grant in every successful OAuth token response that issues a client access token, including refresh responses.  
  Reason (developer acts): No independently known permitted field set for an unnarrowed wildcard request.  
  Reason code: fixture:staged-wildcard-selection  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
FAIL · 7.3-2 · Core line 1415 · AS-32/token-response-carries-granted-authorization-details@7.3-2  
  Core: Each element MUST contain \`type\` equal to \`https://pdpp.dev/data-access\` and \`grant\` containing the complete immutable grant defined by this section.  
  Detail: The observed behavior failed this check. A Core token response carries one complete { type, grant } result for the bound grant.  
  Evidence: A Core token response carries one complete { type, grant } result for the bound grant. (source: AS-32/token-response-carries-granted-authorization-details)  
  Evidence: The case captured HTTP 200. (source: Captured exchange)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
CASE NOT RUN (record: FAIL) · 7.3-2 · Core line 1415 · AS-32/refresh-result-preserves-immutable-grant@7.3-2  
  Core: Each element MUST contain \`type\` equal to \`https://pdpp.dev/data-access\` and \`grant\` containing the complete immutable grant defined by this section.  
  Reason (developer acts): No initial OAuth token response from the same refresh family.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
CASE NOT RUN (record: FAIL) · 7.3-2 · Core line 1415 · AS-32/package-token-result-contains-distinct-immutable-grants@7.3-2  
  Core: Each element MUST contain \`type\` equal to \`https://pdpp.dev/data-access\` and \`grant\` containing the complete immutable grant defined by this section.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
CASE NOT RUN (record: FAIL) · 7.3-2 · Core line 1415 · AS-32/package-refresh-preserves-distinct-immutable-grants@7.3-2  
  Core: Each element MUST contain \`type\` equal to \`https://pdpp.dev/data-access\` and \`grant\` containing the complete immutable grant defined by this section.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
CASE NOT RUN (record: FAIL) · 7.3-2 · Core line 1415 · AS-32/wildcard-token-grant-preserves-approved-fields@7.3-2  
  Core: Each element MUST contain \`type\` equal to \`https://pdpp.dev/data-access\` and \`grant\` containing the complete immutable grant defined by this section.  
  Reason (developer acts): No independently known permitted field set for an unnarrowed wildcard request.  
  Reason code: fixture:staged-wildcard-selection  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
FAIL · 7.3-3 · Core line 1415 · AS-32/token-response-carries-granted-authorization-details@7.3-3  
  Core: The AS MUST NOT substitute the original selection request or a lossy summary.  
  Detail: The observed behavior failed this check. A Core token response carries one complete { type, grant } result for the bound grant.  
  Evidence: A Core token response carries one complete { type, grant } result for the bound grant. (source: AS-32/token-response-carries-granted-authorization-details)  
  Evidence: The case captured HTTP 200. (source: Captured exchange)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
CASE NOT RUN (record: FAIL) · 7.3-3 · Core line 1415 · AS-32/refresh-result-preserves-immutable-grant@7.3-3  
  Core: The AS MUST NOT substitute the original selection request or a lossy summary.  
  Reason (developer acts): No initial OAuth token response from the same refresh family.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
CASE NOT RUN (record: FAIL) · 7.3-3 · Core line 1415 · AS-32/package-token-result-contains-distinct-immutable-grants@7.3-3  
  Core: The AS MUST NOT substitute the original selection request or a lossy summary.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
CASE NOT RUN (record: FAIL) · 7.3-3 · Core line 1415 · AS-32/package-refresh-preserves-distinct-immutable-grants@7.3-3  
  Core: The AS MUST NOT substitute the original selection request or a lossy summary.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-5 · Core line 1417 · AS-53/empty-stream-permission-minimum@7.3-5  
  Core: Omitted optional streams are not grants and MUST NOT appear as authorized in the result.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-5 · Core line 1417 · AS-32/client-result-contains-only-approved-inventory@7.3-5  
  Core: Omitted optional streams are not grants and MUST NOT appear as authorized in the result.  
  Reason (developer acts): Requires a captured successful synthetic consent result with an independently known approved subset.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-9 · Core line 1421 · AS-32/package-token-result-contains-distinct-immutable-grants@7.3-9  
  Core: For a credential that a companion binding defines to cover several grants, the AS MUST return every covered grant as a separate element.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-9 · Core line 1421 · AS-32/package-refresh-preserves-distinct-immutable-grants@7.3-9  
  Core: For a credential that a companion binding defines to cover several grants, the AS MUST return every covered grant as a separate element.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-10 · Core line 1421 · AS-32/package-token-result-contains-distinct-immutable-grants@7.3-10  
  Core: It MUST NOT merge fields, instances, or resources across grants.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-10 · Core line 1421 · AS-32/package-refresh-preserves-distinct-immutable-grants@7.3-10  
  Core: It MUST NOT merge fields, instances, or resources across grants.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-12 · Core line 1423 · AS-32/token-response-agrees-with-authenticated-rs@7.3-12  
  Core: The AS MUST return the same resolved grant facts to the client and to an authenticated RS, apart from token-specific active-state and expiry fields.  
  Reason (developer acts): A complete client grant to compare with the authenticated RS. See 7.3-2.  
  Reason code: blocked-by:7.3-2  
  Next step: Settle 7.3-2 first, then rerun this case.  
  Observed violation of 7.3-2: The token response did not carry one complete { type, grant } result for the bound grant.  
  Violation evidence: The token response did not carry one complete { type, grant } result for the bound grant. (source: token response)  
NOT RUN · 7.3-12 · Core line 1423 · AS-32/refresh-result-preserves-immutable-grant@7.3-12  
  Core: The AS MUST return the same resolved grant facts to the client and to an authenticated RS, apart from token-specific active-state and expiry fields.  
  Reason (developer acts): No initial OAuth token response from the same refresh family.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-12 · Core line 1423 · AS-32/package-refresh-preserves-distinct-immutable-grants@7.3-12  
  Core: The AS MUST return the same resolved grant facts to the client and to an authenticated RS, apart from token-specific active-state and expiry fields.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-13 · Core line 1423 · AS-32/grant-result-is-delivered-only-through-the-authenticated-exchange@7.3-13  
  Core: The AS MUST protect result delivery as part of the authenticated OAuth exchange.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.3-14 · Core line 1425 · AS-32/client-result-contains-only-approved-inventory@7.3-14  
  Core: The AS MUST NOT include inventory for unapproved sources or instances.  
  Reason (developer acts): Requires a captured successful synthetic consent result with an independently known approved subset.  
  Reason code: control:owner-review  
  Next step: Bind the adapter member owner-review and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.8-1 · Core line 1483 · AS-10/first-single-use-token-has-bounded-expiry@7.8-1  
  Core: The first token MUST have a finite expiration, set by AS local policy and, when the grant has \`expires\_at\`, no later than \`expires\_at\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.8-3 · Core line 1483 · AS-10/first-single-use-read-window-closes-at-expiry@7.8-3  
  Core: After the window ends, no access token carries the grant, and introspection MUST NOT report the grant active for reads.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
INCONCLUSIVE · 7.8-4 · Core line 1483 · AS-10/single-use-grant-consumed@7.8-4  
  Core: After first issuance, the AS MUST reject further access-token issuance against the consumed grant, except a successor access token from the same refresh-token family issued before the window ends.  
  Reason (developer acts): The pinned Data Connect HTTP API cannot isolate another access-token issuance against an existing grant.  
  Reason code: rerun  
  Next step: The exchange was incomplete or inconclusive. Rerun this case; if it recurs, check the target's availability.  
NOT RUN · 7.9-1 · Core line 1492 · AS-37/processing-issuance@7.9-1  
  Core: When a grant is revoked, read access ends and the AS MUST issue no further processing authority under it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.9-2 · Core line 1493 · AS-37/processing-issuance@7.9-2  
  Core: The AS MUST NOT issue processing authority that outlasts it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.9-3 · Core line 1495 · AS-37/processing-issuance@7.9-3  
  Core: An erasure instruction is the exception: from its effective time, the AS MUST issue no further processing authority, under any grant of the same client, that permits use of the data the instruction covers (\[Erasure\](\#erasure)).  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.9-4 · Core line 1495 · AS-37/processing-issuance@7.9-4  
  Core: Authority MUST NOT outlast a known future effective time of an advance instruction.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.2-18 · Core line 1397 · AS-3/wildcard-grant-stream-names-are-unique@7.2-18  
  Core: Unique stream name within the grant.  
  Reason (developer acts): No independently known permitted field set for an unnarrowed wildcard request.  
  Reason code: fixture:staged-wildcard-selection  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.14-1 · Core line 1558 · AS-42/immediate-erasure-preserves-advance-election-and-cannot-be-postponed@7.14-1  
  Core: ASs and clients MUST enforce these limits using conservative time bounds that include clock uncertainty.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.14-1 · Core line 1558 · AS-43/D5-deletion-date-only-after-authenticated-receipt@7.14-1  
  Core: ASs and clients MUST enforce these limits using conservative time bounds that include clock uncertainty.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-1 · Core line 1566 · AS-41/P1-owner-withdrawal-requires-each-disposition@7.15-1  
  Core: The AS MUST obtain an explicit disposition for each grant in the action's scope.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-1 · Core line 1566 · AS-41/P1-withdrawal-records-each-owner-disposition@7.15-1  
  Core: The AS MUST obtain an explicit disposition for each grant in the action's scope.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-2 · Core line 1566 · AS-41/P1-owner-withdrawal-requires-each-disposition@7.15-2  
  Core: Before the final step, the AS MUST list the complete affected set and distinguish grants it will end from ended grants whose held-data disposition it will record.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-2 · Core line 1566 · AS-46/P9-decommission-distinguishes-four-disposition-stages@7.15-2  
  Core: Before the final step, the AS MUST list the complete affected set and distinguish grants it will end from ended grants whose held-data disposition it will record.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-4 · Core line 1572 · AS-46/P7-security-revocation-offers-later-disposition@7.15-4  
  Core: The AS MUST show the owner that the grant ended and why, and MUST offer the disposition until the owner chooses.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-5 · Core line 1574 · AS-46/P9-decommission-distinguishes-four-disposition-stages@7.15-5  
  Core: Before an AS stops answering lifecycle queries for good, it MUST offer the owner a disposition for every grant whose held data may remain.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-6 · Core line 1574 · AS-46/P9-decommission-distinguishes-four-disposition-stages@7.15-6  
  Core: It MUST show each disposition as offered, recorded, sent, or receipt reported.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-7 · Core line 1574 · AS-46/P9-decommission-distinguishes-four-disposition-stages@7.15-7  
  Core: It MUST warn the owner about each \`delete\` that no client has received yet: once the AS stops answering, the client cannot learn of it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-8 · Core line 1576 · AS-41/P1-owner-withdrawal-requires-each-disposition@7.15-8  
  Core: Any interface through which the owner ends a grant, including a programmatic or MCP interface, MUST require an explicit disposition for every grant in the action's scope.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-9 · Core line 1576 · AS-41/P1-owner-withdrawal-requires-each-disposition@7.15-9  
  Core: The AS MUST reject a request that lacks one and MUST NOT apply a default.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-13 · Core line 1578 · AS-42/advance-election-survives-declared-restore-until-original-ending@7.15-13  
  Core: The AS MUST durably record the election as an erasure instruction whose effective time is the end of the grant.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-14 · Core line 1578 · AS-42/advance-election-survives-declared-restore-until-original-ending@7.15-14  
  Core: Before that time, the election alone MUST NOT revoke the grant, prohibit use, or prohibit issuance of processing authority.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-15 · Core line 1578 · AS-42/immediate-erasure-preserves-advance-election-and-cannot-be-postponed@7.15-15  
  Core: An immediate erasure request for the same grant MUST end the grant and make that instruction effective at that ending.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-16 · Core line 1578 · AS-42/advance-election-survives-declared-restore-until-original-ending@7.15-16  
  Core: It MUST retain the instruction identifier and original acceptance record.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-16 · Core line 1578 · AS-42/immediate-erasure-preserves-advance-election-and-cannot-be-postponed@7.15-16  
  Core: It MUST retain the instruction identifier and original acceptance record.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-17 · Core line 1578 · AS-42/P1-keep-then-owner-erasure@7.15-17  
  Core: While held data of an ended grant may remain (\[Lifecycle durability\](\#lifecycle-durability)), the AS MUST let the owner request its erasure.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.15-18 · Core line 1578 · AS-42/immediate-erasure-preserves-advance-election-and-cannot-be-postponed@7.15-18  
  Core: An effective instruction MUST NOT be cancelled or postponed.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.17-1 · Core line 1593 · AS-44/D1-main-store-restore-never-revives-erased-grant@7.17-1  
  Core: The AS MUST NOT return a positive assessment for a grant to which an erasure instruction applies.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.17-1 · Core line 1593 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.17-1  
  Core: The AS MUST NOT return a positive assessment for a grant to which an erasure instruction applies.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.17-2 · Core line 1593 · AS-40/assessment-computation-uses-latest-acknowledged-event@7.17-2  
  Core: The AS MUST compute every positive assessment from state ordered after every terminal event it has acknowledged (\[Lifecycle durability\](\#lifecycle-durability)).  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-1 · Core line 1612 · AS-44/acknowledged-instruction-survives-disposable-service-reopen@7.18-1  
  Core: The AS MUST record each instruction durably before acknowledging it, with an identifier, the grant, and its acceptance time (\[Lifecycle durability\](\#lifecycle-durability)).  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-1 · Core line 1612 · AS-44/terminal-currency-evidence-failure-prevents-acknowledgement@7.18-1  
  Core: The AS MUST record each instruction durably before acknowledging it, with an identifier, the grant, and its acceptance time (\[Lifecycle durability\](\#lifecycle-durability)).  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-2 · Core line 1614 · AS-44/P1a-partial-package-delete-preserves-recorded-clocks@7.18-2  
  Core: A later \`keep\` disposition, a retry, expiry, a new grant, or reapproval MUST NOT cancel it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-2 · Core line 1614 · AS-42/immediate-erasure-preserves-advance-election-and-cannot-be-postponed@7.18-2  
  Core: A later \`keep\` disposition, a retry, expiry, a new grant, or reapproval MUST NOT cancel it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-20 · Core line 1650 · AS-43/processing-owner-stop-time@7.18-20  
  Core: The AS MUST show the owner the time by which that processing stops under the defining profile, for example "training on this data stops by 21:40".  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-23 · Core line 1652 · AS-43/D5-owner-stage-and-recorded-event-clocks@7.18-23  
  Core: It MUST also record, separately, the receipt time and any completion or exception that a client reports.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-24 · Core line 1652 · AS-43/owner-delete-displays-scope-delivery-and-outage-terms@7.18-24  
  Core: When the owner chooses \`delete\`, the AS MUST state the applicable scope and exceptions.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-25 · Core line 1652 · AS-43/owner-delete-displays-scope-delivery-and-outage-terms@7.18-25  
  Core: It MUST state that the client learns of the instruction only when it obtains an answer from the AS, which it attempts daily while it runs.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-26 · Core line 1652 · AS-43/owner-delete-displays-scope-delivery-and-outage-terms@7.18-26  
  Core: It MUST state that an attempt is not an answer, and that there is no maximum delivery delay.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-27 · Core line 1652 · AS-43/owner-delete-displays-scope-delivery-and-outage-terms@7.18-27  
  Core: It MUST state what happens if the AS stops answering for good before the client receives the instruction.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-30 · Core line 1654 · AS-43/D5-deletion-date-only-after-authenticated-receipt@7.18-30  
  Core: The AS MUST NOT show a receipt-based deletion deadline calculated from its acceptance time or from its first return of the instruction.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-30 · Core line 1654 · AS-25/P4-family-delete-without-owner-receipt-date@7.18-30  
  Core: The AS MUST NOT show a receipt-based deletion deadline calculated from its acceptance time or from its first return of the instruction.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-30 · Core line 1654 · AS-39/D5-conveyed-delete-without-receipt-date@7.18-30  
  Core: The AS MUST NOT show a receipt-based deletion deadline calculated from its acceptance time or from its first return of the instruction.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-31 · Core line 1654 · AS-43/D5-owner-stage-and-recorded-event-clocks@7.18-31  
  Core: It MUST show which stages it has recorded: requested, sent, receipt reported, and completion or exception reported.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-31 · Core line 1654 · AS-46/P9-decommission-distinguishes-four-disposition-stages@7.18-31  
  Core: It MUST show which stages it has recorded: requested, sent, receipt reported, and completion or exception reported.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.18-32 · Core line 1654 · AS-43/D5-deletion-date-only-after-authenticated-receipt@7.18-32  
  Core: Until a receipt is reported, it MUST show the latest recorded stage and no deletion date, for example "sent on 2 November; no receipt reported".  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-1 · Core line 1688 · AS-39/D2-expired-token-and-indistinguishable-grant-errors@7.21-1  
  Core: Every AS MUST provide it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-5 · Core line 1709 · AS-39/D2d-observed-malformed-requests-are-rejected-with-invalid-request@7.21-5  
  Core: The AS MUST reject, with HTTP 400 \`invalid\_request\`, a malformed request, a missing required parameter, an unknown parameter value, and a request that carries both \`report\` and \`pdpp\_disposition\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-10 · Core line 1715 · AS-39/D2b-observed-assertion-audience-jti-and-replay@7.21-10  
  Core: The AS MUST reject an assertion with any other audience or with a missing or empty \`jti\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-11 · Core line 1715 · AS-39/D2b-observed-assertion-audience-jti-and-replay@7.21-11  
  Core: It MUST reject reuse of a \`jti\` already accepted for that client while the previously accepted assertion remains valid.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-14 · Core line 1715 · AS-39/D2b-observed-dpop-proof-binding-refusals@7.21-14  
  Core: The AS MUST check the proof as RFC 9449 Section 4.3 defines, including \`jti\` replay detection.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-14 · Core line 1715 · AS-39/D2b-observed-dpop-proof-checks-and-jti-replay@7.21-14  
  Core: The AS MUST check the proof as RFC 9449 Section 4.3 defines, including \`jti\` replay detection.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-15 · Core line 1716 · AS-39/D2c-observed-disabled-never-presented-token-is-refused@7.21-15  
  Core: It MUST be able to disable any token it issued, including one never presented to this operation.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-16 · Core line 1716 · AS-47/D3-recovery-only-queries-and-writes-covered-grants@7.21-16  
  Core: It MUST then refuse that token for this operation.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-18 · Core line 1717 · AS-47/D3-recovery-only-queries-and-writes-covered-grants@7.21-18  
  Core: For a public client, the AS MUST support \[lifecycle recovery\](\#lifecycle-recovery).  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-18 · Core line 1717 · AS-47/D3b-observed-recovery-grants-lifecycle-access-only@7.21-18  
  Core: For a public client, the AS MUST support \[lifecycle recovery\](\#lifecycle-recovery).  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-20 · Core line 1735 · AS-39/D2-expired-token-and-indistinguishable-grant-errors@7.21-20  
  Core: The AS MUST use the same entry schema and error in each of these cases, echoing only the requested \`grant\_id\`, so that a caller cannot tell them apart.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-22 · Core line 1746 · AS-47/D3-recovery-only-queries-and-writes-covered-grants@7.21-22  
  Core: The AS MUST end the grant if it has not ended.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-23 · Core line 1746 · AS-39/D5-conveyed-delete-records-owner-choice-time@7.21-23  
  Core: When \`reported\_at\` is present, the request also reports that receipt, and the AS MUST record that event time under the rules for \`report=received\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-24 · Core line 1746 · AS-39/D5-conveyed-delete-without-receipt-date@7.21-24  
  Core: When it is absent, the AS records the erasure request but MUST NOT infer a receipt time or a receipt-based deadline from the request's arrival.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-25 · Core line 1748 · AS-42/C9-retained-until-accepts-only-three-forms@7.21-25  
  Core: The AS MUST reject, with \`invalid\_request\`, a \`reported\_at\` later than the request, a \`retained\_until\` in none of its three forms, and a date-time \`retained\_until\` earlier than \`reported\_at\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-26 · Core line 1748 · AS-42/C9-legal-hold-display-and-correction-history@7.21-26  
  Core: The AS MUST NOT show a \`retained\` report, or the absence of a report, as completed deletion.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-26 · Core line 1748 · AS-43/D5-deletion-date-only-after-authenticated-receipt@7.21-26  
  Core: The AS MUST NOT show a \`retained\` report, or the absence of a report, as completed deletion.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.21-27 · Core line 1748 · AS-42/C9-legal-hold-display-and-correction-history@7.21-27  
  Core: It MUST show the end of a \`retained\` report in the form the client gave: a date, the event or condition, or that the end is unknown.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.22-3 · Core line 1804 · AS-47/rejects-malformed-and-unapproved-recovery-details@7.22-3  
  Core: The AS MUST reject a malformed or mixed request with \`invalid\_authorization\_details\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.22-4 · Core line 1806 · AS-47/rejects-malformed-and-unapproved-recovery-details@7.22-4  
  Core: The AS MUST authenticate the owner and verify that it issued each named grant to the requesting client for that owner, including when the grant has ended.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.22-5 · Core line 1806 · AS-47/rejects-malformed-and-unapproved-recovery-details@7.22-5  
  Core: It MUST reject the element with \`invalid\_authorization\_details\` when any grant fails that check, without revealing which grant failed.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.22-6 · Core line 1806 · AS-47/recovery-review-and-retained-approval-bind-exact-scope@7.22-6  
  Core: Before approval it MUST show the client, source, purpose, and issue date of each grant.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.22-7 · Core line 1806 · AS-47/recovery-review-and-retained-approval-bind-exact-scope@7.22-7  
  Core: It MUST state that recovery permits lifecycle queries, erasure reports, and client-conveyed erasure requests for those grants, but gives no read or processing authority.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.22-8 · Core line 1806 · AS-47/recovery-review-and-retained-approval-bind-exact-scope@7.22-8  
  Core: The approved grant identifier set and client binding MUST be fixed in the approval artifact and retained consent evidence.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.22-9 · Core line 1808 · AS-47/D3-recovery-only-queries-and-writes-covered-grants@7.22-9  
  Core: Its lifecycle validity is separate from introspection \`active\`: introspection MUST report \`active: false\`, and the RS MUST reject it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.22-10 · Core line 1808 · AS-47/recovery-does-not-create-or-reopen-data-grant@7.22-10  
  Core: Issuance MUST NOT create or reopen any data grant, read window, or processing authority.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7-1739-3 · Core line 1739 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7-1739-3  
  Core: When the AS cannot compute an answer from ordered state (\[Lifecycle durability\](\#lifecycle-durability)), it returns HTTP 503 \`temporarily\_unavailable\` with \`Retry-After\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-1 · Core line 1814 · AS-44/D4-owner-discloses-durability-and-cache-limits@7.23-1  
  Core: The AS MUST disclose that limitation in its durability statement below.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-3 · Core line 1816 · AS-44/acknowledged-instruction-survives-disposable-service-reopen@7.23-3  
  Core: The AS MUST record each terminal event durably before it acknowledges the event to the owner or to a client.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-3 · Core line 1816 · AS-44/terminal-currency-evidence-failure-prevents-acknowledgement@7.23-3  
  Core: The AS MUST record each terminal event durably before it acknowledges the event to the owner or to a client.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-3 · Core line 1816 · AS-44/P4-family-delete-survives-takeover-and-reopen@7.23-3  
  Core: The AS MUST record each terminal event durably before it acknowledges the event to the owner or to a client.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-4 · Core line 1817 · AS-40/assessment-computation-uses-latest-acknowledged-event@7.23-4  
  Core: That record MUST be totally ordered against the AS's issuance of tokens, processing authority, and positive assessments.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-4 · Core line 1817 · AS-44/pending-lifecycle-write-rechecks-ordered-authority@7.23-4  
  Core: That record MUST be totally ordered against the AS's issuance of tokens, processing authority, and positive assessments.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D1-main-store-restore-never-revives-erased-grant@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D1a-no-authorization-code-issuance-from-restored-history@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D1a-no-device-code-issuance-from-restored-history@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D1a-no-token-redelivery-issuance-from-restored-history@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D1a-refresh-cannot-revive-revoked-grant@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D1a-restored-token-cannot-authenticate-lifecycle-write@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D1a-package-fanout-cannot-revive-revoked-child@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D1a-no-second-code-redemption-or-single-use-window@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-5 · Core line 1817 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.23-5  
  Core: A backup restore or a failover through a path that the AS declares its mechanism detects MUST NOT make any enforcement point act on a history that omits an acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-6 · Core line 1818 · AS-40/assessment-computation-uses-latest-acknowledged-event@7.23-6  
  Core: Each path MUST compute its result from state that includes every terminal event acknowledged before the computation.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-6 · Core line 1818 · AS-44/pending-lifecycle-write-rechecks-ordered-authority@7.23-6  
  Core: Each path MUST compute its result from state that includes every terminal event acknowledged before the computation.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-6 · Core line 1818 · AS-44/D1a-package-fanout-cannot-revive-revoked-child@7.23-6  
  Core: Each path MUST compute its result from state that includes every terminal event acknowledged before the computation.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-7 · Core line 1819 · AS-44/D1-restored-history-cannot-compute-a-positive-introspection@7.23-7  
  Core: That result's original computation MUST meet the ordering rule.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-7 · Core line 1819 · AS-44/D1-in-flight-introspection-rechecks-history-at-takeover@7.23-7  
  Core: That result's original computation MUST meet the ordering rule.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-10 · Core line 1820 · AS-44/D1-main-store-restore-never-revives-erased-grant@7.23-10  
  Core: The AS MUST NOT then use it to report a revoked grant active, to issue or re-deliver a token for that grant, or to issue processing authority.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-10 · Core line 1820 · AS-44/D1a-no-authorization-code-issuance-from-restored-history@7.23-10  
  Core: The AS MUST NOT then use it to report a revoked grant active, to issue or re-deliver a token for that grant, or to issue processing authority.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-10 · Core line 1820 · AS-44/D1a-no-device-code-issuance-from-restored-history@7.23-10  
  Core: The AS MUST NOT then use it to report a revoked grant active, to issue or re-deliver a token for that grant, or to issue processing authority.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-10 · Core line 1820 · AS-44/D1a-no-token-redelivery-issuance-from-restored-history@7.23-10  
  Core: The AS MUST NOT then use it to report a revoked grant active, to issue or re-deliver a token for that grant, or to issue processing authority.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-10 · Core line 1820 · AS-44/D1a-refresh-cannot-revive-revoked-grant@7.23-10  
  Core: The AS MUST NOT then use it to report a revoked grant active, to issue or re-deliver a token for that grant, or to issue processing authority.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-11 · Core line 1820 · AS-44/D1-main-store-restore-never-revives-erased-grant@7.23-11  
  Core: It MUST NOT use it to authenticate a write or to return a positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-11 · Core line 1820 · AS-44/D1a-restored-token-cannot-authenticate-lifecycle-write@7.23-11  
  Core: It MUST NOT use it to authenticate a write or to return a positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-11 · Core line 1820 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.23-11  
  Core: It MUST NOT use it to authenticate a write or to return a positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-12 · Core line 1820 · AS-44/D1-stale-advance-election-never-establishes-erasure@7.23-12  
  Core: The AS MUST NOT promote an advance election to an effective instruction, or infer an effective time, from stale state.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-13 · Core line 1821 · AS-44/D1a-package-fanout-cannot-revive-revoked-child@7.23-13  
  Core: A restore of the data that read enforcement uses MUST NOT reopen reads under a grant whose revocation the AS acknowledged.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-14 · Core line 1823 · AS-44/D1-main-store-restore-never-revives-erased-grant@7.23-14  
  Core: After a restore or failover through a declared path, an enforcement point MUST NOT treat a history as current until it establishes that the history includes every acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-14 · Core line 1823 · AS-44/D1-stale-replica-never-promotes-obsolete-advance-election@7.23-14  
  Core: After a restore or failover through a declared path, an enforcement point MUST NOT treat a history as current until it establishes that the history includes every acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-14 · Core line 1823 · AS-44/D1-in-flight-introspection-rechecks-history-at-takeover@7.23-14  
  Core: After a restore or failover through a declared path, an enforcement point MUST NOT treat a history as current until it establishes that the history includes every acknowledged terminal event.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-15 · Core line 1823 · AS-44/terminal-currency-evidence-failure-prevents-acknowledgement@7.23-15  
  Core: Before acknowledging a terminal event, the AS MUST durably advance whatever evidence its mechanism uses.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-16 · Core line 1823 · AS-44/D1-main-store-restore-never-revives-erased-grant@7.23-16  
  Core: If an enforcement point cannot establish currency, it MUST fail closed as this section requires until authoritative facts are recovered.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-16 · Core line 1823 · AS-44/D1-stale-replica-never-promotes-obsolete-advance-election@7.23-16  
  Core: If an enforcement point cannot establish currency, it MUST fail closed as this section requires until authoritative facts are recovered.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-16 · Core line 1823 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.23-16  
  Core: If an enforcement point cannot establish currency, it MUST fail closed as this section requires until authoritative facts are recovered.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-17 · Core line 1824 · AS-44/D1a-no-second-code-redemption-or-single-use-window@7.23-17  
  Core: The AS MUST record each durably before it returns a response that discloses or relies on it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-18 · Core line 1824 · AS-44/D1-ids-are-not-reused-after-restore@7.23-18  
  Core: The AS MUST NOT reuse either after any restore, failover, or rollback, whether or not its mechanism detects it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-19 · Core line 1824 · AS-44/D1-pairwise-identifier-survives-restore@7.23-19  
  Core: On a declared path, it MUST NOT reassign a pairwise identifier.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-20 · Core line 1825 · AS-44/D1-main-store-restore-never-revives-erased-grant@7.23-20  
  Core: While the AS cannot establish a grant's history, it MUST fail closed for that grant: it issues and re-delivers no token, issues no processing authority, reports no active introspection result, and returns no positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-20 · Core line 1825 · AS-44/D1a-no-authorization-code-issuance-from-restored-history@7.23-20  
  Core: While the AS cannot establish a grant's history, it MUST fail closed for that grant: it issues and re-delivers no token, issues no processing authority, reports no active introspection result, and returns no positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-20 · Core line 1825 · AS-44/D1a-no-device-code-issuance-from-restored-history@7.23-20  
  Core: While the AS cannot establish a grant's history, it MUST fail closed for that grant: it issues and re-delivers no token, issues no processing authority, reports no active introspection result, and returns no positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-20 · Core line 1825 · AS-44/D1a-no-token-redelivery-issuance-from-restored-history@7.23-20  
  Core: While the AS cannot establish a grant's history, it MUST fail closed for that grant: it issues and re-delivers no token, issues no processing authority, reports no active introspection result, and returns no positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-20 · Core line 1825 · AS-44/D1a-restored-token-cannot-authenticate-lifecycle-write@7.23-20  
  Core: While the AS cannot establish a grant's history, it MUST fail closed for that grant: it issues and re-delivers no token, issues no processing authority, reports no active introspection result, and returns no positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-20 · Core line 1825 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.23-20  
  Core: While the AS cannot establish a grant's history, it MUST fail closed for that grant: it issues and re-delivers no token, issues no processing authority, reports no active introspection result, and returns no positive assessment.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-21 · Core line 1825 · AS-44/D1-main-store-restore-never-revives-erased-grant@7.23-21  
  Core: It MUST NOT rebuild an active grant from an older backup.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-22 · Core line 1826 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.23-22  
  Core: While its history is unavailable, the AS MUST still accept an owner's revocation, disposition, or erasure request, and MUST NOT reject one for that reason.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-23 · Core line 1826 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.23-23  
  Core: It MUST record each such request durably before it acknowledges it, and MUST apply each to the history before any answer for the affected grant once the history is re-established.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-24 · Core line 1826 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.23-24  
  Core: It MUST show the owner that the action is recorded and pending, and that the AS issues no tokens or processing authority and returns no positive assessments for the affected grants meanwhile.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-25 · Core line 1826 · AS-44/D4-owner-discloses-durability-and-cache-limits@7.23-25  
  Core: It MUST explain that read access ends within Section 10's bounded propagation period; an existing cached introspection result can permit reads only within its original cache lifetime and applicable read deadline.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-26 · Core line 1827 · AS-44/P1a-partial-multi-grant-action-records-each-grant@7.23-26  
  Core: For an action affecting several grants, the AS MUST durably record a result for each grant.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-27 · Core line 1827 · AS-44/P1a-partial-package-delete-preserves-recorded-clocks@7.23-27  
  Core: It MUST NOT report the action complete until every requested grant ending and every requested disposition has been durably recorded.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-28 · Core line 1827 · AS-44/P1a-partial-package-delete-preserves-recorded-clocks@7.23-28  
  Core: A partial result MUST identify each grant as recorded or pending, without treating a pending result as complete.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-29 · Core line 1828 · AS-44/D4-history-loss-pends-owner-action-and-fails-closed@7.23-29  
  Core: The AS MUST show the owner whether each terminal event is pending or recorded.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-29 · Core line 1828 · AS-46/P9-decommission-distinguishes-four-disposition-stages@7.23-29  
  Core: The AS MUST show the owner whether each terminal event is pending or recorded.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-33 · Core line 1828 · AS-44/D4-owner-discloses-durability-and-cache-limits@7.23-33  
  Core: An AS that keeps its history on a single disk MUST NOT claim that the record survives loss of that disk.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 7.23-37 · Core line 1829 · AS-44/terminal-record-omits-deleted-source-value@7.23-37  
  Core: These records MUST NOT contain deleted source data.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-3 · Core line 2002 · AS-9/separated-core-client-context-carries-approved-bindings@8.3-3  
  Core: Every entry for one \`(source\_id, instance\_id)\` MUST name the same \`rs\_instance\`; the RS MUST reject conflicting entries as \`grant\_invalid\` before serving data.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-4 · Core line 2004 · AS-29/separated-grants-preserve-pairwise-and-cross-source-instance-scope@8.3-4  
  Core: For a given issuer, subject, and receiving client, the AS MUST assign instance handles that identify only one instance across all sources.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-5 · Core line 2004 · AS-9/separated-owner-context-is-grantless-and-unique@8.3-5  
  Core: The AS MUST apply the same cross-source uniqueness requirement to an owner's handles.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-6 · Core line 2004 · AS-29/separated-grants-preserve-pairwise-and-cross-source-instance-scope@8.3-6  
  Core: A \`pdpp\_instance\_bindings\` response MUST NOT contain the same \`instance\_id\` under different \`source\_id\` values.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.3-6 · Core line 2004 · AS-9/separated-owner-context-is-grantless-and-unique@8.3-6  
  Core: A \`pdpp\_instance\_bindings\` response MUST NOT contain the same \`instance\_id\` under different \`source\_id\` values.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · 8.15-10 · Core line 2376 · 8.15-10/positive-client-context-includes-known-expiry@8.15-10  
  Core: The AS MUST include \`exp\` in every positive introspection response for an expiring PDPP token.  
  Reason (developer acts): Ordinary AS/RS captures assembled as a separated introspection fixture (issuance, frozen-read and time-read captures with independently recorded approval facts). The recorder captures each lookup, but this target does not yet assemble those captures into the fixture.  
  Reason code: control:separatedIntrospectionFixture  
  Next step: Bind the adapter member separatedIntrospectionFixture and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P1-4 · Core line 2666 · AS-42/P1-keep-permits-held-data@P1-4  
  Core: A \`keep\` grant answers \`permitted\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P2-1 · Core line 2668 · AS-26/P2-package-sibling-remains-readable@P2-1  
  Core: A answers \`erase\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P2-2 · Core line 2668 · AS-26/P2-package-sibling-remains-readable@P2-2  
  Core: B still reads, and its answer is \`permitted\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P3-2 · Core line 2669 · AS-46/P3-narrowing-erases-old-grant-and-binds-new-fields@P3-2  
  Core: G answers \`erase\`, and the client deletes its G copy.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P4-7 · Core line 2670 · AS-44/P4-revocation-completes-after-durable-request-crash@P4-7  
  Core: In a variant, the AS crashes after it durably retains the request and before it completes the request's effects.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · P6-2 · Core line 2672 · AS-42/P6-expired-grant-permits-held-data@P6-2  
  Core: The answer is \`expired\` and \`permitted\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · P6-3 · Core line 2672 · AS-42/P6-advance-election-effective-at-expiry@P6-3  
  Core: In the variant, the answer is \`erase\` with \`effective\_at\` equal to \`expires\_at\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
NOT RUN · D2-1 · Core line 2687 · AS-39/D2-expired-token-and-indistinguishable-grant-errors@D2-1  
  Core: The expired token authenticates a query and cannot authenticate a write.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · D2-2 · Core line 2687 · AS-39/D2-expired-token-and-indistinguishable-grant-errors@D2-2  
  Core: Queries for another client's grant, an unknown grant, and an uncovered grant use the same HTTP handling, entry schema, and \`invalid\_grant\` error.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · D2-3 · Core line 2687 · AS-39/D2-expired-token-and-indistinguishable-grant-errors@D2-3  
  Core: Only the requested \`grant\_id\` differs; no field distinguishes those categories.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · D3-4 · Core line 2688 · AS-47/D3-recovery-only-queries-and-writes-covered-grants@D3-4  
  Core: A request that mixes a recovery detail with a data-access detail is rejected with \`invalid\_authorization\_details\`.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · D5-1 · Core line 2690 · AS-43/D5-deletion-date-only-after-authenticated-receipt@D5-1  
  Core: A revoked token authenticates the query that delivers the instruction.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-revocation-16 · Core line 2783 · AS-44/P4-revocation-completes-after-durable-request-crash@S10-revocation-16  
  Core: Before it applies any effect of a revocation request that carries a recorded disposition, the AS MUST durably retain the request's complete grant scope, including grants already ended or consumed, the disposition, any \`reported\_at\`, and credential binding.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
NOT RUN · S10-revocation-17 · Core line 2783 · AS-44/P4-revocation-completes-after-durable-request-crash@S10-revocation-17  
  Core: The AS MUST record a conveyed disposition before, or atomically with, the refresh-family revocation that carries it.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: fixture:completed-observation  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
Needs the implementer's signed statement · 5.3-1 · Core line 779  
  Core: The authorization server MUST treat \`publisher.id\` as authenticated only where an accepted channel or configured mapping binds that publisher to the declaration; absent that binding it MUST NOT support source acceptance, redirect policy, attribution, or any other trust decision.  
  Why a statement is needed: Signed statement for 5.3-1  
Needs the implementer's signed statement · 5.3-1-mn · Core line 779  
  Core: The authorization server MUST treat \`publisher.id\` as authenticated only where an accepted channel or configured mapping binds that publisher to the declaration; absent that binding it MUST NOT support source acceptance, redirect policy, attribution, or any other trust decision.  
  Why a statement is needed: Signed statement for 5.3-1-mn  
Needs the implementer's signed statement · 5.10-3 · Core line 938  
  Core: Without such a binding, the authorization server MUST NOT rely on \`publisher.id\` for source acceptance, attribution, redirect policy, or any other trust decision.  
  Why a statement is needed: Signed statement for 5.10-3  
Needs the implementer's signed statement · 6.L1032-1-m · Core line 1032  
  Core: If it has no positive trust signal, it MUST treat the client as unverified and SHOULD display an "unverified app" indicator.  
  Why a statement is needed: Signed statement for 6.L1032-1-m  
Needs the implementer's signed statement · 6.9-6 · Core line 1164  
  Core: An operator of an AS or RS MUST NOT use owner data that it holds in that role for AI training, except under a training grant issued to it as a client.  
  Why a statement is needed: Signed statement for 6.9-6  
Needs the implementer's signed statement · 6.10-7 · Core line 1174  
  Core: The approval surface for an AI training detail MUST state that learned parameters produced under valid processing authority may be kept and used for the reviewed purpose after the grant ends or the owner requests erasure.  
  Why a statement is needed: Signed statement for 6.10-7  
Needs the implementer's signed statement · 6.10-8 · Core line 1174  
  Core: It MUST also state that stored examples remain subject to erasure and retention duties.  
  Why a statement is needed: Signed statement for 6.10-8  
Needs the implementer's signed statement · 6.10-9 · Core line 1174  
  Core: It MUST NOT claim that keeping learned parameters is exempt from applicable law or from an order to restrict, retrain, or destroy the model.  
  Why a statement is needed: Signed statement for 6.10-9  
Needs the implementer's signed statement · 6.10-10 · Core line 1174  
  Core: It MUST NOT claim that the model is anonymous, that withdrawal or erasure removes the owner's data from learned parameters, or that erasing the training data removes all personal information from the model.  
  Why a statement is needed: Signed statement for 6.10-10  
Needs the implementer's signed statement · 6.12-30 · Core line 1236  
  Core: The AS MUST prevent systematic differences in processing time from revealing that state.  
  Why a statement is needed: Signed statement for 6.12-30  
Needs the implementer's signed statement · 7.4-3 · Core line 1429  
  Core: The identifier MUST NOT be reversible by clients: a client cannot derive the internal identifier, or another client's identifier, from it.  
  Why a statement is needed: Signed statement for 7.4-3  
Needs the implementer's signed statement · 7-1378-5 · Core line 1378  
  Core: The \`subject.id\` is an opaque string, unique within the issuing AS's namespace.  
  Why a statement is needed: Signed statement for 7-1378-5  
Needs the implementer's signed statement · 7-1390-9 · Core line 1390  
  Core: \`id\` is an opaque identifier of the approving person, unique within the issuing AS's namespace.  
  Why a statement is needed: Signed statement for 7-1390-9  
ERROR · 8.L2001a · Core line 2001 · observed  
  Core: For a Core client token, one \`{ type, grant }\` element per authorized grant, using the same shape as the \[client-visible authorization result\](\#authorization-result) in Section 7.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The Core token's authorization\_details did not carry one complete client-visible Core grant.. File it under the governing MUST record (8.0-1).  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-5c · Core line 2518 · observed  
  Core: Rejects a request in which any authorization-details object has an unsupported type or is invalid under its type's definition (Section 6).  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The AS accepted invalid request 3 (of 4) instead of refusing it: the terminal answer issued a correlated authorization code.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-6b · Core line 2519 · observed  
  Core: Rejects a detail with a code outside Appendix A that lacks a non-empty \`purpose\_description\`, and displays that description.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The AS accepted invalid request 1 (of 1) instead of refusing it: the terminal answer issued a correlated authorization code.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-27b · Core line 2543 · observed  
  Core: Rejects a \`time\_range\` with no bound, a bound whose type does not match the field's format, an invalid bound, or a \`since\` not before \`until\`; the OAuth/RAR binding returns \`invalid\_authorization\_details\`.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The AS accepted invalid request 7 (of 8) instead of refusing it: the terminal answer issued a correlated authorization code.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-31b · Core line 2547 · observed  
  Core: Rejects a \`retention.max\_duration\` that is not in the form \`PnD\`.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The AS accepted invalid request 1, 2, 3, 4, 5, 6, 7, 8, 9 (of 10) instead of refusing it: invalid request 1: the terminal answer issued a correlated authorization code; invalid request 2: the terminal answer issued a correlated authorization code; invalid request 3: the terminal answer issued a correlated authorization code; invalid request 4: the terminal answer issued a correlated authorization code; invalid request 5: the terminal answer issued a correlated authorization code; invalid request 6: the terminal answer issued a correlated authorization code; invalid request 7: the terminal answer issued a correlated authorization code; invalid request 8: the terminal answer issued a correlated authorization code; invalid request 9: the terminal answer issued a correlated authorization code.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-33 · Core line 2549 · observed  
  Core: Advertises \`https://pdpp.dev/data-access\` and \`https://pdpp.dev/grant-lifecycle\` in \`authorization\_details\_types\_supported\` and rejects unknown detail types, and a detail that carries a member it does not define.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The advertised Core types or the corresponding request validation did not match.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
Needs the implementer's signed statement · AS-38 · Core line 2554  
  Core: Its operator does not use owner data held in the AS role for AI training, except under a training grant issued to it as a client.  
  Why a statement is needed: Signed statement for AS-38  
Needs the implementer's signed statement · AS-44f · Core line 2560  
  Core: Describes the durability it actually provides, including the disk and host losses it does not survive, the restore and rollback paths its mechanism does not detect, and what such a path can revive.  
  Why a statement is needed: Signed statement for AS-44f  
ERROR · AS-45 · Core line 2561 · observed  
  Core: Shows in final owner review what happens to held data after the grant ends, as \[Recipient commitments and approval\](\#recipient-commitments) defines.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The observed review section omits post-ending data use, erasure and the applicable retention terms.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
Needs the implementer's signed statement · AS-54a · Core line 2570  
  Core: Demonstrates equivalent pre-authentication observables when only protected owner state varies.  
  Why a statement is needed: Signed statement for AS-54a  
Needs the implementer's signed statement · AS-54b · Core line 2570  
  Core: Demonstrates equivalent client-visible eligibility denials after review.  
  Why a statement is needed: Signed statement for AS-54b  
Needs the implementer's signed statement · AS-54c · Core line 2570  
  Core: Includes status, response shape and size, redirects, headers, transaction behavior, and timing in its evidence.  
  Why a statement is needed: Signed statement for AS-54c  
Needs the implementer's signed statement · AS-55a · Core line 2571  
  Core: Records the entry points, protected-state variants, timing method, and observation limits exercised by its authorization-privacy tests.  
  Why a statement is needed: Signed statement for AS-55a  
Needs the implementer's signed statement · AS-55b · Core line 2571  
  Core: Reports an unobserved supported path as UNVERIFIED rather than passed.  
  Why a statement is needed: Signed statement for AS-55b  
ERROR · AS-56a · Core line 2572 · observed  
  Core: States during final owner review that ordinary access confers no independent-recipient disclosure authority.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The observed review section omits that ordinary access confers no independent-recipient disclosure authority.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
ERROR · AS-56b · Core line 2572 · observed  
  Core: Distinguishes parties acting for the client.  
  Reason (suite acts): Product behaviour was observed that this record cannot judge: The observed review section omits the distinction for processors acting on the app's behalf.. File it under the governing MUST record.  
  Reason code: suite-error  
  Next step: A suite maintainer must add the missing case or fix the observation; a target change alone cannot decide this.  
Needs the implementer's signed statement · S10-grant-integrity-1 · Core line 2749  
  Core: Implementations MUST treat grants as tamper-sensitive.  
  Why a statement is needed: Signed statement for S10-grant-integrity-1  
NOT TESTED DIRECTLY · 7-1382-4 · Core line 1382  
  Core: Machine-readable purpose (see Appendix A).  
  Reason: Names the \`purpose\_code\` field of a grant detail. It states no duty of its own; the rules for the purpose value are separate records.  
NOT TESTED DIRECTLY · P3-5 · Core line 2669  
  Core: Choosing not to reacquire does not fail this case.  
  Reason: Says how the P3 case is judged: a client that chooses not to reacquire data does not fail it. No target conduct can break it. The P3 cases fail a client only for a copy of the old grant that survives or a reacquisition outside the narrower scope.  
OTHER PARTY · P3-4 · Core line 2669  
  Core: Relabeling an old G acquisition never evades its instruction.  
  Duty of: the client that holds the data  
  Core lines that place the duty on the party that holds the data: 2669  
  Why: Core line 2669 (case P3): \`Relabeling an old G acquisition never evades its instruction\` binds the client, which alone acquires data and chooses under which grant to label it. The authorization server issues no label.  
  Deployment declaration: Core line 2669, the narrowing case P3: the sentence names the client  
  Counted apart: no case observed this duty, and it is never counted as a pass.  

source-declaration: pass 0, scoped pass 0, warning 0, fail 0, inconclusive 0, not run 0, error 0, not applicable 21, other party 0, uncovered 0, attested 0  

profile-publisher: pass 0, scoped pass 0, warning 0, fail 0, inconclusive 0, not run 0, error 0, not applicable 34, other party 0, uncovered 0, attested 0  

declaration-publisher: pass 0, scoped pass 0, warning 0, fail 0, inconclusive 0, not run 0, error 0, not applicable 1, other party 0, uncovered 0, attested 0  

registry-maintainer: pass 0, scoped pass 0, warning 0, fail 0, inconclusive 0, not run 0, error 0, not applicable 3, other party 0, uncovered 0, attested 0  

specification-publisher: pass 0, scoped pass 0, warning 0, fail 0, inconclusive 0, not run 0, error 0, not applicable 2, other party 0, uncovered 0, attested 0  

conformance-report-publisher: pass 0, scoped pass 0, warning 0, fail 0, inconclusive 0, not run 0, error 0, not applicable 17, other party 0, uncovered 0, attested 0  

Shared client duties  
P3-2 · Core line 2669 · NOT RUN  
  Assessed here: The authorization server answers \`erase\` for the revoked grant G after the owner narrows with delete.  
  Duty of the client that holds the data: Core line 2669 (case P3): \`the client deletes its G copy\` is the client's duty; it deletes the copy it holds of the revoked grant G. (Core 2669)  
  Deployment evidence: Core line 2669, the narrowing case P3: the sentence names the client  
  Missing (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  

SHOULD  
authorization-server:  
NOT RUN · 6.5-2 · Core line 1075 · AS-33/authorization-family-detail-metadata@6.5-2  
  Core: An AS that supports \`ui\_locales\` SHOULD publish \`ui\_locales\_supported\` in its RFC 8414 metadata, listing the languages of its user interface.  
  Reason (developer acts): ui\_locales\_supported in the metadata; the metadata alone does not show whether the AS supports ui\_locales  
  Reason code: input:capability:ui-locales  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
authorization-server:  
NOT RUN · 6.R1057-1 · Core line 1057 · 6.R1057-1/authorization-family-server-access-mode-prose-and-language@6.R1057-1  
  Core: Commitments that ARE machine-readable: Structured grant fields (e.g., \`retention.max\_duration\`, \`access\_mode\`) SHOULD be rendered by the AS as server-generated display text (e.g., "Deleted within 90 days", "Ongoing access until you revoke it").  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
NOT RUN · 6.5-4 · Core line 1083 · 6.R1057-1/authorization-family-server-access-mode-prose-and-language@6.5-4  
  Core: The AS SHOULD use the same priority list to choose the language of its own consent-surface text.  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
NOT RUN · 6.5-5 · Core line 1083 · AS-7a/authorization-family-attributed-claims-and-requester-display@6.5-5  
  Core: The AS SHOULD isolate the direction of each display value and each client-authored value it renders, for example with \`dir="auto"\` in HTML, or between U+2068 FIRST STRONG ISOLATE and U+2069 POP DIRECTIONAL ISOLATE in plain text.  
  Reason (developer acts): Isolated requester metadata and trust control. Data Connect verifies a client only from the metadata document served at the client's own https client\_id, which this sandboxed run cannot host, and its server reads no operator-registered names or trust.  
  Reason code: control:controls.setClientIdentityNames  
  Next step: Bind the adapter member controls.setClientIdentityNames and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
NOT RUN · 6.5-5 · Core line 1083 · AS-34a/authorization-family-localized-display-binding@6.5-5  
  Core: The AS SHOULD isolate the direction of each display value and each client-authored value it renders, for example with \`dir="auto"\` in HTML, or between U+2068 FIRST STRONG ISOLATE and U+2069 POP DIRECTIONAL ISOLATE in plain text.  
  Reason (developer acts): An owner review in a chosen language: Data Connect's consent review has no language choice.  
  Reason code: control:owner-review.language  
  Next step: Bind the adapter member owner-review.language and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
PASS · S11-data-minimization-2 · Core line 2799 · S11-data-minimization-2/authorization-family-requested-streams-and-fields-displayed  
  Core: Authorization servers SHOULD display the specific fields and streams being requested during consent.  
  Evidence: The consent surface names the requested stream and the requested field. (source: Final owner review of the requested stream and fields)  
authorization-server:  
NOT RUN · S10-grant-integrity-2 · Core line 2751 · S10-grant-integrity-2/authorization-family-pushed-authorization-requests  
  Core: Production deployments SHOULD use Pushed Authorization Requests (PAR, RFC 9126).  
  Reason (developer acts): Target claim that the assessed deployment is a production deployment or a test one  
  Reason code: input:role-manifest  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
authorization-server:  
NOT RUN · 7.12-1 · Core line 1528 · 7.12-1/authorization-family-owner-revokes-before-narrower-grant  
  Core: Authorization server UIs SHOULD model this flow as revocation followed by a new grant request.  
  Reason (developer acts): Owner withdrawal to narrow a grant  
  Reason code: control:narrowing  
  Next step: Bind the adapter member narrowing and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
NOT RUN · 5.6-13 · Core line 885 · 5.6-13/authorization-family-nullable-consent-time-exclusion  
  Core: If the field's schema allows null, the AS SHOULD tell the owner that records without a value are not included.  
  Reason (developer acts): An eligible nullable date or date-time field from the target's retained source declaration  
  Reason code: control:controls.declareNullableConsentTime  
  Next step: Bind the adapter member controls.declareNullableConsentTime and rerun this case with --case; see README.md → Run a target.  
resource-server:  
PASS · 8.L2052a · Core line 2052 · 8.L2052a/metadata-publishes-consent-resource-name  
  Core: \`resource\_name\` is RFC 9728's own member for a human-readable resource name, not a PDPP extension; a resource server SHOULD publish it because a consent surface has no other name to display for the resource.  
  Evidence: The resource metadata supplied a nonblank consent-facing name. (source: The consent-facing resource name in RFC 9728 metadata)  
  Evidence: GET /.well-known/oauth-protected-resource → HTTP 200; authorization present: false; redirect location present: false; instance selector present: false; explicit fields present: false; cursor present: false; sync token parameter present: false; next cursor present: false; next sync token present: false (source: The consent-facing resource name in RFC 9728 metadata)  
resource-server:  
NOT RUN · RS-13 · Core line 2592 · RS-13/owner-reads-records-without-a-grant@RS-13  
  Core: SHOULD support owner-authenticated access to the \`/v1/streams/{stream}/records\` query endpoints without a client grant, allowing the data subject to export their own data directly (self-export).  
  Reason (developer acts): Independently arranged records authorized for the tested owner bearer  
  Reason code: fixture:independently-arranged-records-authorized-tested  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
resource-server:  
NOT RUN · 8.L2030b · Core line 2030 · RS-13/owner-reads-records-without-a-grant@8.L2030b  
  Core: Conformant Core RS implementations SHOULD support this capability (see Section 9 conformance item 13).  
  Reason (developer acts): Independently arranged records authorized for the tested owner bearer  
  Reason code: fixture:independently-arranged-records-authorized-tested  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
resource-server:  
NOT RUN · 7.10-3 · Core line 1512 · 7.10-3/invalid-stored-time-operator-diagnostic  
  Core: The resource server SHOULD report a present but invalid stored value to the operator.  
  Reason (developer acts): Target exposes no openFailureProbe invalid-stored-time control with a present invalid stored date-time and the operator diagnostic sink.  
  Reason code: control:resources.openFailureProbe  
  Next step: Bind the adapter member resources.openFailureProbe and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
NOT RUN · 7.L1483-1 · Core line 1483 · AS-10/token-family-first-single-use-window@7.L1483-1  
  Core: That expiration SHOULD be short.  
  Reason (developer acts): Controlled clock for the single-use read window  
  Reason code: control:tokens.controls.advanceTo  
  Next step: Bind the adapter member tokens.controls.advanceTo and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
CASE FAIL (record: WARNING) · AS-35 · Core line 2551 · AS-35/token-family-continuous-token-finite-expiration@AS-35  
  Core: SHOULD give every client access token a finite expiration and SHOULD issue it from a refresh-token family for a \`continuous\` grant, which allows renewal without re-consent while the family remains valid.  
  Detail: An observed active access token did not show finite expiry.  
  Evidence: An observed active access token did not show finite expiry. (source: Initial continuous token expiry)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
authorization-server:  
CASE FAIL (record: WARNING) · AS-35b · Core line 2551 · AS-35/token-family-continuous-token-finite-expiration@AS-35b  
  Core: SHOULD give every client access token a finite expiration and SHOULD issue it from a refresh-token family for a \`continuous\` grant, which allows renewal without re-consent while the family remains valid.  
  Detail: An observed active access token did not show finite expiry.  
  Evidence: An observed active access token did not show finite expiry. (source: Initial continuous token expiry)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
authorization-server:  
CASE FAIL (record: WARNING) · 7-1484-4 · Core line 1484 · AS-35/token-family-continuous-token-finite-expiration@7-1484-4  
  Core: Each client access token issued against it SHOULD have a finite expiration; the AS SHOULD issue such a token from a refresh-token family, which allows renewal without re-consent while the family remains valid.  
  Detail: An observed active access token did not show finite expiry.  
  Evidence: An observed active access token did not show finite expiry. (source: Initial continuous token expiry)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
authorization-server:  
CASE FAIL (record: WARNING) · 7-1484-4b · Core line 1484 · AS-35/token-family-continuous-token-finite-expiration@7-1484-4b  
  Core: Each client access token issued against it SHOULD have a finite expiration; the AS SHOULD issue such a token from a refresh-token family, which allows renewal without re-consent while the family remains valid.  
  Detail: An observed active access token did not show finite expiry.  
  Evidence: An observed active access token did not show finite expiry. (source: Initial continuous token expiry)  
  Evidence: HTTP 200; Decoded object reply; access\_token="\[redacted\]"; refresh\_token="\[redacted\]"; id\_token="\[redacted\]"; authorization\_details="\[redacted\]" (source: POST token endpoint (authorization code))  
  Evidence: HTTP 200; Decoded object reply; authorization\_details="\[redacted\]"; active=present. (source: Token introspection)  
  Next step: Compare the observed detail with the cited Core rule, then rerun this case with --case.  
authorization-server:  
NOT RUN · S10-revocation-9 · Core line 2779 · S10-revocation-4/token-family-refresh-revocation-ends-family-tokens@S10-revocation-9  
  Core: An AS that offers clients a way to disconnect SHOULD support it.  
  Reason (developer acts): First refresh credential  
  Reason code: fixture:first-refresh-credential  
  Next step: Seed the named fixture on the target, then rerun this case with --case; see README.md → Run a target.  
authorization-server:  
NOT RUN · 7.L1808-1 · Core line 1808 · 7.L1808-1/recovery-writes-remain-valid-through-the-deletion-bound  
  Core: The AS SHOULD keep a recovery token valid for lifecycle writes until at least the deletion bound after the client's first authenticated receipt of each covered instruction.  
  Reason (developer acts): An owner-ending and erasure-history fixture: Data Connect advertises no grant lifecycle endpoint, its owner revoke (POST /grants/{id}/revoke) takes no disposition, it records no erasure instruction, and it has no controllable clock.  
  Reason code: control:tokens.openOwnerLifecycle  
  Next step: Bind the adapter member tokens.openOwnerLifecycle and rerun this case with --case; see README.md → Run a target.  
Needs the implementer's signed statement · 5.4-2 · Core line 815  
  Core: If absent, the AS SHOULD display \`streams\[\].description\` or fall back to the stream name.  
  Why a statement is needed: Signed statement for 5.4-2  
Needs the implementer's signed statement · 6.1-7 · Core line 1031  
  Core: If the resolved metadata contains \`policy\_uri\` or \`tos\_uri\`, the AS SHOULD present each during consent.  
  Why a statement is needed: Signed statement for 6.1-7  
Needs the implementer's signed statement · 6.L1032-1 · Core line 1032  
  Core: If it has no positive trust signal, it MUST treat the client as unverified and SHOULD display an "unverified app" indicator.  
  Why a statement is needed: Signed statement for 6.L1032-1  
Needs the implementer's signed statement · 6.L1034-1 · Core line 1034  
  Core: For unverified clients, the AS SHOULD generate a monogram from the resolved display name.  
  Why a statement is needed: Signed statement for 6.L1034-1  
Needs the implementer's signed statement · 6.1-12 · Core line 1035  
  Core: If neither resolved metadata nor inline \`client\_display\` provides a display name, the consent UI SHOULD clearly indicate that the client has not provided display metadata.  
  Why a statement is needed: Signed statement for 6.1-12  
Needs the implementer's signed statement · S10-declaration-retrieval-hygiene-1 · Core line 2722  
  Core: An authorization server SHOULD enforce configured response-size, time, and redirect-depth limits when retrieving a declaration, and SHOULD resolve DNS freshly for each connection attempt.  
  Why a statement is needed: Signed statement for S10-declaration-retrieval-hygiene-1  

MAY  
authorization-server:  
NOT RUN · 7-1419-3 · Core line 1419 · AS-3a/authorization-family-complete-grant-and-protected-delivery@7-1419-3  
  Core: An AS MAY omit only values that the grant definition itself makes optional.  
  Reason (developer acts): An owner review control that sets the grant expiry: Data Connect's consent review has none.  
  Reason code: control:owner-review.set-expiry  
  Next step: Bind the adapter member owner-review.set-expiry and rerun this case with --case; see README.md → Run a target.  
resource-server:  
NOT RUN · 8.10-1 · Core line 2175 · 8.10-1/freshness-lists-each-authorized-instance-once@8.10-1  
  Core: A resource server MAY attach a \`freshness\` array to stream listings, stream metadata, and record-list responses.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
resource-server:  
NOT RUN · 8.10-10 · Core line 2193 · 8.10-1/freshness-lists-each-authorized-instance-once@8.10-10  
  Core: An owner-token response MAY carry \`last\_failure\_at\` in each entry.  
  Reason (developer acts): Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). The version duty (8.17-12) assesses the contract.  
  Reason code: blocked-by:8.17-12  
  Next step: Settle 8.17-12 first, then rerun this case.  
  Observed violation of 8.17-12: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version).  
  Violation evidence: Core HTTP 0.1 was not confirmed on HTTP 400 (missing PDPP-Version). (source: HTTP exchange)  
resource-server:  
NOT RUN · 4.7-27 · Core line 457 · RS-28/evidence-disclosure-is-stable-across-hidden-only-change@4.7-27  
  Core: A resource server MAY decide per record whether to deliver an item only when that decision is independent of hidden data.  
  Reason (developer acts): Requires an evidence-emitting fixture with independent, projection-excluded markers.  
  Reason code: input:capability:evidence-profiles  
  Next step: Supply the named input using README.md or REVIEW.md, then rerun the assessment.  
authorization-server:  
NOT RUN · 5.6-8 · Core line 881 · AS-28/instant-review-and-artifact-preserve-exact-boundaries@5.6-8  
  Core: The AS MAY show a relative label, such as "last 90 days", only if the AS has verified that the label is true for that stream's exact bounds.  
  Reason (developer acts): A disposable OAuth/RAR selection fixture: Data Connect serves PAR, owner review and approval, but its consent review takes no owner stream or field choices on a single request and it refuses the Core minimum and necessity request members, so this target supplies no selection fixture.  
  Reason code: control:selectionFixture  
  Next step: Bind the adapter member selectionFixture and rerun this case with --case; see README.md → Run a target.  
resource-server:  
NOT RUN · 7.20-7 · Core line 1674 · RS-2/O6-fresh-owner-grant-uses-own-recipient@7.20-7  
  Core: An RS MAY disclose owner-held data under a fresh grant to the receiving client, as Section 3 describes.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
NOT RUN · 7.21-21 · Core line 1739 · AS-39/C1a-admits-lifecycle-query-per-retry-interval@7.21-21  
  Core: The AS MAY rate-limit the operation with HTTP 429, but MUST admit at least one query per grant per retry interval from each client.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
authorization-server:  
NOT RUN · 7.23-36 · Core line 1829 · AS-44/resolved-compaction-preserves-rollback-enforcement@7.23-36  
  Core: It MAY compact resolved history to minimal terminal records, but MUST preserve the facts needed to prevent a restore, replay, or later issuance from reviving ended authority or cancelling erasure.  
  Reason (developer acts): An isolated lifecycle deployment: Data Connect has no controllable clock, no backup, restore or crash hook, no grant lifecycle endpoint, and no owner ending that records a disposition or erasure instruction.  
  Reason code: control:lifecycleDeployment  
  Next step: Bind the adapter member lifecycleDeployment and rerun this case with --case; see README.md → Run a target.  
resource-server:  
NOT RUN · 8.13-5 · Core line 2336 · RS-23/owner-single-instance-read-allows-omitted-selector@8.13-5  
  Core: Otherwise \`instance\_id\` is OPTIONAL.  
  Reason (developer acts): Requires a singleInstanceOwnerReadFixture with a known record in exactly one in-scope instance.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
resource-server:  
NOT RUN · 8.13-5 · Core line 2336 · RS-23/client-single-instance-read-allows-omitted-selector@8.13-5  
  Core: Otherwise \`instance\_id\` is OPTIONAL.  
  Reason (developer acts): Requires a singleInstanceClientReadFixture with a seeded record and its client grant.  
  Reason code: control:seed  
  Next step: Bind the adapter member seed and rerun this case with --case; see README.md → Run a target.  
Needs the implementer's signed statement · 5.4-3 · Core line 816  
  Core: If absent, the AS MAY generate a description from the stream schema, or display no detail.  
  Why a statement is needed: Signed statement for 5.4-3  
Needs the implementer's signed statement · 6.1-1 · Core line 1017  
  Core: The AS MAY replace or augment inline values with locally registered metadata, validated binding metadata, validated software-statement metadata, or trust-registry metadata.  
  Why a statement is needed: Signed statement for 6.1-1  

Optional (MAY) records with no case: 68  
OPTIONAL · resource-server · 3.0-3 · Core line 227  
  Core: A personal server MAY disclose owner-held data under the fresh downstream grant; it does not pass the platform grant or a downstream PDPP token to the other relationship.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 4.4-10 · Core line 321  
  Core: Resource servers MAY expire historical change data after a retention period.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 4.7-1 · Core line 416  
  Core: A record that the resource server serves (Section 8) MAY carry an \`evidence\` member.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 5.R858-4 · Core line 858  
  Core: It MAY reject a declaration whose versions it detects do not state the same meaning.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 5.R879-2 · Core line 879  
  Core: A grant with \`time\_range: { since: "2026-01-01T00:00:00Z" }\` on the \`playlists\` stream should be presented as "playlists created at or after 00:00 UTC on 1 January 2026," not just "playlists in time\_range." The AS MAY use any language and phrasing that conveys the meaning.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1023-2 · Core line 1023  
  Core: The \*local-authority\* obligation, which the first does not weaken: the server MAY still deny authorization, rate-limit the client, or require a registry-derived trust or admission result, under local policy and for any reason other than the absence of preregistration.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1033-1 · Core line 1033  
  Core: The AS MAY treat verified domain control as a positive trust signal under obligation 4, and when it does it MUST name the verified domain rather than assert an unqualified verification (for example "Verified domain: example.com", not "Verified app").  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.2-1 · Core line 1039  
  Core: An authorization server MAY support clients that are public and pre-registered by the deployment rather than dynamically registered.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1091-3 · Core line 1091  
  Core: For Appendix A codes, the AS MAY display the Appendix A description when \`purpose\_description\` is absent.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1146-4 · Core line 1146  
  Core: An AS MAY issue shorter-lived or more restricted processing authority when the bound version permits it.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1164-4 · Core line 1164  
  Core: Different grants MAY cover different contributing inputs.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1202-4 · Core line 1202  
  Core: The OAuth/RAR binding returns RFC 9396 \`invalid\_authorization\_details\`, as for other invalid details; \`error\_description\` MAY name the failed check.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1218-1 · Core line 1218  
  Core: The AS MAY validate request syntax, client identity, redirect and resource bindings, and owner-independent capabilities before owner authentication.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1222-2 · Core line 1222  
  Core: It MAY explain the failure within authenticated owner review.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1226-2 · Core line 1226  
  Core: The AS MAY omit that stream only when it is optional.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1228-1 · Core line 1228  
  Core: The AS MAY explain an owner-dependent failure to the authenticated owner within the protected review interaction.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1234-3 · Core line 1234  
  Core: A valid existing owner session MAY satisfy owner authentication.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1236-4 · Core line 1236  
  Core: Required request correlation values and unpredictable transaction values MAY differ when they do not reveal protected owner state.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1250-2 · Core line 1250  
  Core: The AS MAY let the owner remove optional streams and narrow retained streams, but not below a stream's schema-required fields.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1254-1 · Core line 1254  
  Core: An AS MAY present bundles, contextual choices, or detailed controls.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 6.R1280-2 · Core line 1280  
  Core: The AS MAY choose grant expiry under its existing policy.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1333-1 · Core line 1333  
  Core: This is a granularity rule, not an identity rule: \`grant\_id\` identifies a grant, and two grants MAY have the same subject, source, and purpose.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1433-0 · Core line 1433  
  Core: A per-client decentralized identifier (DID), such as a pairwise or peer DID, meets this rule and MAY serve as the pairwise identifier.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1433-2 · Core line 1433  
  Core: The AS MAY use a globally resolvable identifier, such as a DID, as a client's \`subject.id\` only when the owner explicitly chooses to disclose it to that client.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1435-0 · Core line 1435  
  Core: The AS and RS MAY also keep an internal subject identifier, which passes only between them.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1483-7 · Core line 1483  
  Core: A later access token in the same refresh-token family MAY carry the grant, but only inside the window.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1566-3 · Core line 1566  
  Core: One choice MAY apply to all.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1578-0 · Core line 1578  
  Core: The AS MAY let the owner elect deletion before a grant ends.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1654-1 · Core line 1654  
  Core: It MAY show a date measured from a reported receipt time.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1716-0 · Core line 1716  
  Core: Compromise. The AS MAY disable a token for lifecycle use when it learns that the token is compromised.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1808-3 · Core line 1808  
  Core: The AS MAY give it an expiry; absence of an expiry does not make it expired.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 7-1819-0 · Core line 1819  
  Core: A resource server MAY authorize a read using an introspection result cached under Section 8 within its original cache lifetime and applicable read deadline.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1820-4 · Core line 1820  
  Core: A lifecycle answer whose \`held\_data\` is \`erase\` MAY come from such state, but only when the complete instruction was durably effective before that state lost currency: its \`instruction\_id\`, \`accepted\_at\`, \`effective\_at\`, and \`stop\_use\_by\`, and every grant-ending fact it returns.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1820-6 · Core line 1820  
  Core: A refusal or an inactive introspection result MAY also come from such state.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1823-5 · Core line 1823  
  Core: Evidence MAY lag events that have not been acknowledged.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 7-1826-2 · Core line 1826  
  Core: It MAY return a recorded erasure instruction at once, as the bullet above permits.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.L1969b · Core line 1969  
  Core: Current serving metadata MAY route a granted instance, describe current schemas or query capabilities, or reject a request that cannot currently be served.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.L1977c · Core line 1977  
  Core: Legacy interfaces MAY retain their existing permission model outside the declared PDPP surface.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.L1983a · Core line 1983  
  Core: A server MAY return a minimal action receipt under the action permission alone.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · 8.3-2a · Core line 1997  
  Core: It MAY be an internal identifier that differs from the grant's pairwise \`subject.id\`, and the RS MUST NOT disclose it to a client (see \[Pairwise identifiers\](\#pairwise-identifiers)).  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.L2006d · Core line 2006  
  Core: A co-located AS and RS MAY resolve the same context through a local equivalent.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.L2016a · Core line 2016  
  Core: Deployments MAY introduce additional token kinds in companion profiles.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.L2030a · Core line 2030  
  Core: Self-export: An owner holding a valid owner token MAY query their own data using the standard client query endpoints without a client grant.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.L2110e · Core line 2110  
  Core: Current metadata MAY report availability or \`freshness\` (see \[Freshness metadata\](\#freshness)), or reject an unavailable operation, but MUST NOT make the grant appear broader or semantically different than issued.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.12-33 · Core line 2228  
  Core: Owner-token current-capability reads MAY support exact and declared range filters, \`view\`, and declared expansion; those reads consult current serving metadata.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.L2232a · Core line 2232  
  Core: Non-fatal warnings: A list response MAY carry a \`meta.warnings\[\]\` array reporting non-fatal lossiness that the server resolved without failing the request.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.12-34 · Core line 2234  
  Core: Owner-token current-capability reads MAY accept exact filters on declared top-level scalar fields and range filters explicitly declared by current serving metadata.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.12-35 · Core line 2239  
  Core: Owner-token current-capability reads MAY use declared expansion against current serving metadata.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.12-18 · Core line 2263  
  Core: Evidence: A record in the response MAY carry \`evidence\` under \[Record evidence\](\#record-evidence), for client and owner tokens alike.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.13-1 · Core line 2334  
  Core: The record MAY carry \`evidence\` under the same rules as in list records.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · 8.16-6 · Core line 2434  
  Core: When authenticated context establishes the cause, the structured error MAY use \`grant\_expired\` or \`grant\_revoked\`; those codes have HTTP status 401 and type \`authentication\_error\`.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · AS-6c · Core line 2519  
  Core: MAY reject a \`purpose\_code\` based on local policy.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · AS-13d · Core line 2526  
  Core: Owner-token current-capability reads MAY resolve current views.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · AS-22c · Core line 2538  
  Core: MAY reject a declaration whose language versions it detects do not state the same meaning.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · RS-9b · Core line 2587  
  Core: Rejects client-token exact and range \`filter\[...\]\` parameters with 400 \`invalid\_request\` before consulting current declaration metadata; owner-token current-capability reads MAY retain declared filter behavior.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · C1a-3 · Core line 2677  
  Core: The AS admits at least one query per grant per retry interval; other queries MAY receive HTTP 429, which counts as a failed attempt.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · D1-3 · Core line 2685  
  Core: A stale replica MAY return the instruction.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · D1a-5 · Core line 2686  
  Core: A read MAY succeed only under the cached-introspection exception in \[Lifecycle durability\](\#lifecycle-durability), within the result's original cache lifetime and applicable read deadline.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · D4-5 · Core line 2689  
  Core: It MAY return G's erasure instruction meanwhile.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · S10-token-security-19 · Core line 2743  
  Core: An access token issued from a family MAY carry a \`single\_use\` grant only inside that grant's read window (Section 7); a refresh never extends the window or opens a second one.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · S10-revocation-1 · Core line 2777  
  Core: The owner MAY revoke a grant at the AS by a deployment-defined means.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · S10-revocation-2 · Core line 2777  
  Core: The AS MAY also end a grant for a security reason, with the effects that \[Ending paths\](\#ending-paths) defines.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · S10-revocation-3 · Core line 2777  
  Core: A binding MAY also let a client revoke a credential it holds.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · S10-revocation-8 · Core line 2779  
  Core: Support is OPTIONAL.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · S10-revocation-18 · Core line 2783  
  Core: A matching retry MAY finish that recorded operation after its own effects have revoked the credential.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · S11-purpose-limitation-1 · Core line 2803  
  Core: Authorization servers MAY restrict client registrations to specific purpose codes.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · authorization-server · S11-auditability-and-transparency-boundary-1 · Core line 2809  
  Core: Implementations MAY maintain local records of grant issuance, disclosure, sync, token use, and revocation under local policy.  
  A permission: a target cannot fail it, and it is never counted as a pass.  
OPTIONAL · resource-server · S12-predicate-based-grant-scoping-1 · Core line 2888  
  Core: Request-time filters are not grant scope. Owner-token current-capability reads MAY use \`filter\[...\]\` to narrow a result set, but those filters do not narrow any client grant.  
  A permission: a target cannot fail it, and it is never counted as a pass.  

Signed statements (Not screened, not counted)  
