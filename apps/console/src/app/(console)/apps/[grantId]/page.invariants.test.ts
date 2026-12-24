// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
test("the app details keep rendering when the batched deletion-status read fails", () => {
  const source = read("./page.tsx");
  assert.match(source, /include: "endings", client_id: clients[\s\S]*?\.catch\(\(\) => null\);\s*deletionStatusUnavailable = page === null;/);
  assert.match(source, /<AppPage[^>]*deletionStatusUnavailable=\{deletionStatusUnavailable\}/);
});

test("the app page renders scoped deletion receipts with the person's date-time while keeping stage words", () => {
  const source = read("./page.tsx");
  assert.match(source, /if \(!ids.has\(grantId\)\) continue/);
  assert.match(source, /grantDeletionReceiptLines\(\{ lifecycle \}, value => personDateTime\(value, zone, language, loaded.now\)\)/);
  assert.match(source, /deletionByGrant.set\(grantId, \[\.\.\.\(stage \? \[stage\] : \[\]\), \.\.\.receipt\]\)/);
  assert.match(read("./app-page.tsx"), /\.flatMap\(row => row.deletionLines \?\? \[\]\)/);
});

test("every record keeps its filtered subscription and package links on the technical page", () => {
  const source = read("./technical/page.tsx");
  assert.match(source, /app.grantIds.map/);
  assert.match(source, /webhooks\?grant_id=\$\{encodeURIComponent\(id\)\}/);
  assert.match(source, /apps\/grant-packages\/\$\{encodeURIComponent\(packageId\)\}/);
  assert.match(source, /Parent access package/);
});
test("the app page asks before removing all registrations or one source", () => {
  const source = read("./app-page.tsx");
  assert.match(source, /role="alertdialog"/); assert.doesNotMatch(source, /It keeps anything it already read/, "the person chooses that, so the page does not say it for them");
  assert.match(source, /removal.remove\("all", choice, shown\)/); assert.match(source, /removal.remove\(key, choice, shown, source.source\)/);
  assert.match(source, /source.name \|\| appSourceName\(source.source\)/);
});
test("the per-row menu item on an app's page says what its dialog says", () => {
  const source = read("./app-page.tsx");
  // The page-level "Remove access" removes the whole app; this row item stops one source, in the dialog's words.
  const at = source.indexOf("aria-label={approvalOnly ? `Remove approval for ${name}` : `Stop reading ${name}`}");
  assert.ok(at > 0);
  // GRAMMAR.md 5 (round 2): it is the row's one outlined Button, drawn 36px; the coarse-pointer
  // rule in globals.css gives every button a 44px press area (touch-targets.test.ts).
  const button = source.slice(source.lastIndexOf("<", at), source.indexOf(">", at));
  // round-5.md moves this action into the row menu.
  assert.match(button, /<Menu.Item/);
  assert.match(source, /const removeSourceLabel = approvalOnly \? "Remove approval for this source" : "Stop reading this source"/);
  assert.match(source.slice(at, source.indexOf("</Menu.Item>", at)), />\{removeSourceLabel\}$/);
  assert.match(source, /`Remove approval for \$\{name\}\?`/);
  assert.match(source, /`Stop \$\{app.name\} reading \$\{name\}\?`/);
});
// Round 8 B2: a source the owner just removed leaves "What it can read" at once; the rule is deriveAppReadingView (app-access.test.ts).
test("the app page lists the rows deriveAppReadingView returns, not its own filter", () => {
  const source = read("./app-page.tsx");
  assert.match(source, /deriveAppReadingView\(app, removal\.removed\)/);
  assert.match(source, /visibleRows\.map\(/);
});

test("removal is an action row in its own final group", () => {
  const source = read("./app-page.tsx");
  assert.match(source, /<RowGroup label="Remove">\s*\{removal\.question === "all" \? removeAllQuestion : \([\s\S]{0,120}?<Row[\s\S]*?name=\{removeAllLabel\}/);
});

test("the approval controls name the app and still remove only the selected registration", () => {
  const source = read("./app-page.tsx");
  const start = source.indexOf('<RowGroup label="Approvals">');
  assert.ok(start > 0);
  const approvals = source.slice(start, source.indexOf("</RowGroup>", start));
  assert.match(approvals, /const removeApprovalLabel = approvalOnly \? `Remove \$\{app\.name\}’s \$\{days\.length > 1 \? "approvals" : "approval"\}` : `Remove \$\{app\.name\}`/);
  assert.match(approvals, /\{removeApprovalLabel\}<\/Menu\.Item>/);
  assert.match(approvals, /removal\.remove\(key, choice, seen, undefined, \[connection\.clientId\]\)/);
  assert.doesNotMatch(approvals, /Remove this connection/);
});

test("the detail page batches lifecycle reads by related registrations", () => {
  const source = read("./page.tsx");
  assert.doesNotMatch(source, /\blistGrants\(/);
  assert.equal((source.match(/\blistAppAccess\(/g) ?? []).length, 1);
  assert.match(source, /listAppAccess\(undefined, \{ include: "endings", client_id: clients \}\)/);
  assert.match(source, /if \(!ids.has\(grantId\)\) continue/);
});
