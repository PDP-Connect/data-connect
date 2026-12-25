// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Source-regex guard for the operator-console deployment page.
 *
 * The page is a retrieval-diagnostics surface. Agent connection setup lives on
 * /connect, which already renders the MCP URL alongside the per-client
 * commands; the deployment page deliberately does NOT repeat that card.
 *
 * Spec: openspec/specs/reference-implementation-architecture/spec.md
 *       (Operator deployment diagnostics surface)
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PAGE_FILE = `${HERE}../settings/troubleshooting/page.tsx`;
const CHECKS_FILE = `${HERE}../settings/troubleshooting/troubleshooting-checks.tsx`;

const CONNECT_AGENT_CARD_RE = /ConnectAgentCard/;

test("deployment page does not repeat the connect-an-AI-app card", async () => {
  // The card is just an MCP URL with a copy button, and /connect already
  // renders that URL plus the per-client setup commands. Two copies of the
  // same endpoint on two surfaces is one more place to drift.
  const src = await readFile(PAGE_FILE, "utf8");
  assert.doesNotMatch(src, CONNECT_AGENT_CARD_RE);
});

test("Troubleshooting leaves the sibling links to For developers and goes back through Settings", async () => {
  // The pages for someone who runs a server are listed once, on /settings/for-developers; Troubleshooting is under This server.
  const src = await readFile(PAGE_FILE, "utf8");
  assert.doesNotMatch(src, /href="\/server-checks\/access-for-scripts-and-tools"/);
  assert.match(src, /settingsTrail\("Troubleshooting"\)/);
});

test("server page leads with reachability and folds diagnostics under Details", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  // Brief settings-pages, decision 2: plain server status comes before the checks and technical details.
  // Settings repair brief, decision 1: reachability comes from the browser-side address check.
  assert.ok(src.includes('title="Troubleshooting"'));
  const checks = await readFile(CHECKS_FILE, "utf8");
  assert.doesNotMatch(src + checks, /The server is reachable/);
  assert.match(src, /<TroubleshootingChecks[^>]+inputs=\{extractReadinessInputs\(report\)\}/);
  assert.match(checks, /<RemoteAccessSetting[^>]+onCheckStatus=\{setRemoteAccessCheck\}/);
  assert.match(checks, /<ServerChecks[^>]+inputs=\{inputs\} remoteAccessCheck=\{remoteAccessCheck\} underHeadline=\{support\} \/>/);
  assert.doesNotMatch(src + checks, /<details/);
  // GRAMMAR.md 1: the page kind draws the closed Technical details, and the server diagnostics are a row inside it.
  assert.match(checks, /<CheckPage technicalFold=/);
  assert.match(src, /<Row href="\/server-checks\/technical" name="Server diagnostics" \/>/);
});

test("the Details fold opens when the rebuild action returns, so its result is seen", async () => {
  // RAISE-RULES.md 6: a failed action shows its sentence; the rebuild notice and
  // error render inside Details, so the fold must open on ?notice= / ?error=.
  const src = await readFile(`${HERE}../server-checks/technical/page.tsx`, "utf8");
  assert.match(src, /open=\{\s*Boolean\(params\.error\) \|\| params\.notice === "dataset_summary_rebuilt"\s*\}/);
});

test("Troubleshooting draws the result of the checks first and keeps what is running in the closed part", async () => {
  const checks = await readFile(CHECKS_FILE, "utf8");
  const order = ["<ServerChecks ", '<RowGroup id="troubleshooting-remote-access" label="Remote access">'].map((part) => checks.indexOf(part));
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1]!)), "checks, then Remote access");
  assert.match(checks, /technicalFold=\{<><div className="rr-g-group" ref=\{setDetails\} \/>\{children\}<\/>\}/);
  const page = await readFile(PAGE_FILE, "utf8");
  assert.match(page, /\{measurements\}\s*\{running\}\s*<RowGroup>/);
  assert.doesNotMatch(page, /protocolName/);
  assert.match(await readFile(`${HERE}../server-checks/technical/page.tsx`, "utf8"), /getProductIdentity\(\)\.protocolName\} second="Protocol"/);
});
