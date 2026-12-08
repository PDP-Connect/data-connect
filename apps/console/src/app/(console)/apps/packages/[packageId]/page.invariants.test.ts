// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Source-regex invariants for the grant-package detail page and its
 * server-action revoke flow.
 *
 * The revoke affordance is the entire reason this page exists; if it
 * loses its confirmation gate or the server action drops its owner-
 * session check, the page becomes a one-click cascade-revoke vector
 * for anyone who can land a CSRF on the operator console. These tests
 * pin the safety surface:
 *
 *   1. The page wires its form to `revokePackageAction` (server
 *      action), not to a hand-rolled POST or a client component.
 *   2. The form carries a `confirm_revoke` field; the action enforces
 *      `confirm_revoke=yes` server-side.
 *   3. The action re-verifies the owner session via
 *      `requireDashboardAccess` before calling the revoke helper.
 *   4. Child grant rows link to `/apps/[grantId]` with
 *      `encodeURIComponent` over the id.
 *   5. The page never renders secret-shaped fields.
 *
 * Spec: openspec/changes/add-grant-package-operator-visibility/
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PAGE_FILE = `${HERE}../../grant-packages/[packageId]/page.tsx`;
const ACTION_FILE = `${HERE}revoke-action.ts`;
const REF_CLIENT_FILE = fileURLToPath(new URL("../../../lib/ref-client.ts", import.meta.url));

const FORM_ACTION_RE = /action=\{revokePackageAction\}/;
const CONFIRM_FIELD_RE = /name="confirm_revoke"/;
const CHILD_HREF_RE = /\/apps\/\$\{encodeURIComponent\(child\.grant_id\)\}/;
const FORBIDDEN_FIELDS_RE = /\b(access_token|refresh_token|token_hash|package_secret|client_secret)\b/;
const ROUTE_PARAM_DECODE_RE = /decodeURIComponent\(/;
const PACKAGE_SOURCE_NAMES = /appSourceName\(child\.source, sourceNames\)/g;

const SERVER_DIRECTIVE_RE = /^"use server"/;
const REQUIRE_ACCESS_RE = /requireDashboardAccess\(/;
const CONFIRM_GUARD_RE = /confirm\s*!==\s*"yes"|confirm\s*===\s*"yes"/;
const REVOKE_CALL_RE = /revokeGrantPackage\(\s*packageId\s*\)/;
const PARTIAL_FAILURE_IMPORT_RE = /GrantPackageRevokePartialFailureError/;
const PARTIAL_FAILURE_BRANCH_RE = /err\s+instanceof\s+GrantPackageRevokePartialFailureError/;
const REF_REQUEST_BODY_RE = /class RefRequestError[\s\S]*readonly bodyText: string/;
const PARTIAL_FAILURE_PARSE_RE =
  /parsed\.object\s*!==\s*"grant_package_revoke_result"[\s\S]*parsed\.status\s*!==\s*"partial_failure"/;
const PARTIAL_FAILURE_THROW_RE = /throw new GrantPackageRevokePartialFailureError\(result(?:, err)?\)/;
const PARTIAL_FAILURE_COPY_RE = /Access remains active/;
const CUMULATIVE_FETCH_RE = /getCumulativeClientAccess\(packageId\)/;
const CUMULATIVE_SECTION_RE = /title="Cumulative client access"/;
const CUMULATIVE_EXPERIMENTAL_RE = /Reference-experimental/;
const CUMULATIVE_LINEAGE_LINK_RE = /\/apps\/grant-packages\/\$\{encodeURIComponent\(member\.package_id\)\}/;
const PARENT_LINK_RE = /\/apps\/grant-packages\/\$\{encodeURIComponent\(pkg\.parent_package_id\)\}/;
const CUMULATIVE_IFACE_RE = /export interface CumulativeClientAccess/;
const CUMULATIVE_FN_RE = /export async function getCumulativeClientAccess/;
const PARENT_FIELD_RE = /parent_package_id: string \| null/;

test("package detail page wires its revoke form to the server action with a confirm_revoke field", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  const confirmation = await readFile(new URL("../../remove-access-confirmation.tsx", import.meta.url), "utf8");
  assert.match(src, FORM_ACTION_RE);
  assert.match(confirmation, CONFIRM_FIELD_RE);
});

test("package detail presents app facts and confirms the effect in plain words", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  // RAISE-RULES 2 and 5: the app name is the page title and removal names what happens.
  assert.match(src, /<ThingPage title=\{appName\}/);
  assert.match(src, /title="What it can read"/);
  assert.match(src, /title="Remove access"/);
  assert.match(src, /will no longer read your data\. It keeps what it already read\./);
});

test("package access removal uses the shared confirmation with Cancel", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  // apps-repair.md P2: the app page's remove confirmation has a Cancel control.
  assert.match(src, /<RemovePackageAccess[\s\S]*?action=\{revokePackageAction\}/);
});

test("package page displays the returned lifecycle and active access count", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  // apps-repair.md P2: package status comes from the server and the count reflects live child accesses.
  assert.match(src, /pkg\.status === "revoked"/);
  assert.match(src, /<StatusBadge status=\{pkg\.status\}/);
  assert.match(src, /const activeChildren = activePackageAccesses\(pkg\.children\)/);
  assert.match(src, /activeChildren\.flatMap/);
  assert.match(src, /active access/);
});

test("source: package detail page does not decode the route param a second time (Next already did)", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.doesNotMatch(src, ROUTE_PARAM_DECODE_RE);
});

test("package detail page links children to grant detail pages with encodeURIComponent", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, CHILD_HREF_RE);
});

test("package detail page never renders secret-shaped fields", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.doesNotMatch(src, FORBIDDEN_FIELDS_RE);
});

test("package access uses shared source names without connection identifiers", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  // DIRECTION.md, PAGE-RULES 6: Apps pages use data source names and keep raw IDs out of visible copy.
  assert.equal((src.match(PACKAGE_SOURCE_NAMES) ?? []).length, 2);
  assert.doesNotMatch(src, /formatSourceWithConnectionForDisplay/);
});

test("revoke server action declares 'use server' and re-verifies the owner session", async () => {
  const src = await readFile(ACTION_FILE, "utf8");
  assert.match(src, SERVER_DIRECTIVE_RE);
  assert.match(src, REQUIRE_ACCESS_RE);
});

test("revoke server action enforces confirm_revoke=yes before calling revokeGrantPackage", async () => {
  const src = await readFile(ACTION_FILE, "utf8");
  assert.match(src, CONFIRM_GUARD_RE);
  assert.match(src, REVOKE_CALL_RE);
  // The confirm guard MUST appear before the revoke call in source order;
  // otherwise the revoke helper would run even on unconfirmed submissions.
  const confirmIdx = src.search(CONFIRM_GUARD_RE);
  const revokeIdx = src.search(REVOKE_CALL_RE);
  assert.ok(confirmIdx >= 0 && revokeIdx >= 0);
  assert.ok(confirmIdx < revokeIdx, "confirm_revoke guard must precede the revokeGrantPackage call in source order");
});

test("package detail page renders the reference-experimental cumulative per-client lineage view", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, CUMULATIVE_FETCH_RE, "page must fetch the cumulative client access view");
  assert.match(src, CUMULATIVE_SECTION_RE, "page must render a cumulative client access section");
  assert.match(src, CUMULATIVE_EXPERIMENTAL_RE, "cumulative view must carry the reference-experimental label");
  assert.match(src, CUMULATIVE_LINEAGE_LINK_RE, "lineage members must link to their own package detail pages");
  assert.match(src, PARENT_LINK_RE, "a linked package must surface a pivot to its parent package");
});

test("ref-client exposes a typed cumulative client access surface", async () => {
  const refClientSrc = await readFile(REF_CLIENT_FILE, "utf8");
  assert.match(refClientSrc, CUMULATIVE_IFACE_RE);
  assert.match(refClientSrc, CUMULATIVE_FN_RE);
  assert.match(refClientSrc, PARENT_FIELD_RE);
});

test("revoke flow preserves package partial-failure details for the operator", async () => {
  const actionSrc = await readFile(ACTION_FILE, "utf8");
  assert.match(actionSrc, PARTIAL_FAILURE_IMPORT_RE);
  assert.match(actionSrc, PARTIAL_FAILURE_BRANCH_RE);

  const refClientSrc = await readFile(REF_CLIENT_FILE, "utf8");
  assert.match(refClientSrc, REF_REQUEST_BODY_RE);
  assert.match(refClientSrc, PARTIAL_FAILURE_PARSE_RE);
  assert.match(refClientSrc, PARTIAL_FAILURE_THROW_RE);
  assert.match(refClientSrc, PARTIAL_FAILURE_COPY_RE);
});

// Round 3 regression. `pkg.status` is a DERIVED lifecycle that reads
// "expired" once a deadline passes (reference-implementation/server/
// grant-lifecycle.ts). Gating the revoke form on it silently removed the
// owner's control from every expired-but-never-revoked package: revoking one
// is still a meaningful, durable act that cascades to child grants, tokens
// and members, and the reference route accepts it — it guards on the
// persisted column, not the derived one. The gate must read the same field
// the backend does.
const REVOKE_GATE_USES_PERSISTED_RE = /const isRevocable = \(pkg\.persisted_status \?\? pkg\.status\) === "active"/;
const REVOKE_SECTION_GATED_RE = /\{isRevocable \?/;
const REVOKE_GATE_NOT_DERIVED_RE = /const is\w+ = pkg\.status === "active"/;
const PERSISTED_STATUS_FIELD_RE = /persisted_status\?: string;/;

test("revoke form is gated on the persisted status, never the derived lifecycle", async () => {
  const pageSrc = await readFile(PAGE_FILE, "utf8");
  assert.match(pageSrc, REVOKE_GATE_USES_PERSISTED_RE);
  assert.match(pageSrc, REVOKE_SECTION_GATED_RE);
  // An expired package has not been revoked; gating on the derived status
  // would drop the revoke affordance the moment its deadline passed.
  assert.doesNotMatch(
    pageSrc,
    REVOKE_GATE_NOT_DERIVED_RE,
    "revocability must not be derived from the displayed lifecycle"
  );
});

test("ref-client types persisted_status so the console can tell revoked from expired", async () => {
  const refClientSrc = await readFile(REF_CLIENT_FILE, "utf8");
  assert.match(refClientSrc, PERSISTED_STATUS_FIELD_RE);
});
