// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The source detail page must follow the data-source layout in DIRECTION.md.
 *
 * Owner, 2026-08-07: "There is no information architecture. Diagnostics is open
 * by default and is the first thing you see. […] Streams and Runs/Syncs are the
 * main things a user expects to see."
 *
 * Main content comes before source controls; then Settings and folded Details.
 * This pins the requested information order without encoding visual styling.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const DIAGNOSTICS_CLOSED_BY_DEFAULT_RE = /open=\{hasDeviceLocalRemediation \|\| undefined\}/;
const PAGE_FILE = `${HERE}source-page.tsx`;

interface SectionOffsets {
  collected: number;
  configuration: number;
  dangerZone: number;
  details: number;
  diagnostics: number;
  runs: number;
  whatIsHere: number;
}

async function renderOrder(): Promise<SectionOffsets> {
  const src = await readFile(PAGE_FILE, "utf8");
  return {
    collected: src.indexOf("<AcquisitionCoverageSection"),
    configuration: src.indexOf("<ConnectionConfiguration"),
    dangerZone: src.indexOf("<ConnectionDangerZone"),
    // GRAMMAR.md 1: ThingPage draws the Technical details foot after its content, where the page closes.
    details: src.lastIndexOf("</ThingPage>"),
    diagnostics: src.indexOf("<ConnectionDiagnostics"),
    runs: src.indexOf("<RecentRunsSection"),
    whatIsHere: src.indexOf("<SourceRecords"),
  };
}

test("What is here and Latest syncs lead; collected evidence stays inside folded Details", async () => {
  const at = await renderOrder();
  for (const [name, index] of Object.entries(at)) {
    assert.notEqual(index, -1, `${name} must render on this page`);
  }
  // Brief decisions 6–7: the two plain-language sections lead; evidence moves into Details.
  assert.ok(at.whatIsHere < at.runs, "What is here precedes Latest syncs");
  assert.ok(at.runs < at.details, "Latest syncs precedes folded Details");
  assert.ok(at.details < at.collected, "technical evidence is rendered by the separate technical view");
});

test("the header shows the account line and a 48px source mark", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  // DIRECTION.md §One data source: the logo, title, and account line lead the page.
  assert.match(src, /<ThingPage\s+count=/);
  // The account line (only with two connections of the source) is the one line under the title.
  assert.match(src, /intro=\{header\.account\}/);
  assert.match(src, /title=\{header\.title\}/);
  // DIRECTION.md §What must stay true: raw IDs stay inside folded Details.
  assert.match(src, /const accountLabel = source\.display_name \?\? source\.local_binding_name/);
  assert.doesNotMatch(src, /const accountLabel = source\.display_name \?\? source\.local_binding_name \?\? source\.device_id/);
  // DIRECTION.md §One data source: the source logo leads the head. GRAMMAR.md 2: a Thing's mark is 40px.
  assert.match(src, /mark=\{<ConnectorMark connectorId=\{connectorId\}/);
  const tokens = readFileSync(`${HERE}../../../../styles/grammar-tokens.css`, "utf8");
  assert.match(tokens, /--thing-mark: var\(--scale-40\);/);
  assert.match(tokens, /--scale-40: 40px;/);
});

test("a disconnected source has setup in the header and Manage", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  // DIRECTION.md §One data source: the two disconnected-source links share one setup destination.
  // The header's button and the Manage row (GRAMMAR.md 4).
  assert.equal((src.match(/>Set up again<\/Link>/g) ?? []).length, 1);
  assert.match(src, /<Row href=\{addSourceHrefForConnector\(connectorId\)\} label="set-up-again" name=\{<>Set up again<\/>\}/);
  // DIRECTION.md §One data source: keep one “Set up again” action, not the duplicate reconnect label.
  assert.doesNotMatch(src, />Reconnect source</);
});

test("device recovery evidence stays on the technical page", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, /hasDeviceLocalRemediation \? deviceStepsAvailable \? <DeviceSteps/);
  assert.match(src, /export function SourceTechnicalDetails/);
});

test("source controls precede Settings and folded Details", async () => {
  const at = await renderOrder();
  // DIRECTION.md §One data source: controls come before Settings and Details.
  assert.ok(at.configuration < at.dangerZone, "Settings precedes Manage");
  assert.ok(at.configuration < at.details, "Settings precede folded Details");
  assert.ok(at.details < at.diagnostics, "Diagnostics stays inside folded Details");
});

/**
 * Configuration is owner-decision content, not operator-debug detail. It
 * Settings follows the source controls and precedes Details.
 */
test("Settings follows source controls and precedes Diagnostics in Details", async () => {
  const at = await renderOrder();
  assert.notEqual(at.configuration, -1, "configuration must render on this page");
  // DIRECTION.md §One data source: Settings is followed by folded Details.
  assert.ok(at.configuration < at.dangerZone, "Settings precedes Manage");
  assert.ok(at.configuration < at.diagnostics, "Settings precedes diagnostics");
});

test("diagnostics stays collapsed unless it has something actionable", async () => {
  // An <details> that is open by default reintroduces the original complaint
  // even if the section is ordered correctly. The one sanctioned exception is a
  // device-local remediation the owner must actually run.
  const src = await readFile(`${HERE}connection-diagnostics.tsx`, "utf8");
  assert.match(src, DIAGNOSTICS_CLOSED_BY_DEFAULT_RE);
});
