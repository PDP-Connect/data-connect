// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const source = readFileSync(fileURLToPath(new URL("./interaction-form.tsx", import.meta.url)), "utf8");
const MANUAL_DONE_RE = /if \(kind === "manual_action"\) \{\s*return "Done";/;

test("cancelling a request asks for confirmation before submitting the cancellation", () => {
  assert.match(source, /function handleCancel\(\) \{\s*setConfirmingCancel\(true\);\s*\}/);
  assert.match(source, /function confirmCancel\(\) \{\s*submitWithStatus\(new FormData\(\), "cancelled"\);/);
  assert.match(source, /Cancel this request\? DataConnect stops waiting for your answer\./);
  assert.match(source, /Yes, cancel interaction/);
  assert.match(source, /Keep answering/);
  // DIRECTION.md, “What must stay true” #4: preserve the existing interaction-cancel control.
  assert.match(source, /Cancel/);
});

test("a manual request with no fields has a Done action", () => {
  assert.match(source, MANUAL_DONE_RE);
});

test("embedded code submits take the Needs you row's emphasis; standalone submits retain the primary action", () => {
  assert.match(source, /const submitTone = inNeedsRow \? needActionTone : "filled"/);
  assert.match(source, /const needActionTone = useNeedActionTone\(\)/);
  assert.match(source, /<Button tone=\{submitTone\}[^>]*type="submit"/);
  const loader = readFileSync(new URL("./pending-run-code.tsx", import.meta.url), "utf8");
  assert.match(loader, /<RunInteractionForm[\s\S]*inNeedsRow=\{inNeedsRow\}/);
  const home = readFileSync(new URL("../../components/views/standing-overview.tsx", import.meta.url), "utf8");
  assert.match(home, /<CodeStep \{\.\.\.props\} inNeedsRow/);
});

test("a code card says the service's own words once and never this app's stand-in for them", async () => {
  const { serviceMessage } = await import("../../lib/run-assistance.ts");
  assert.equal(serviceMessage({ message: "Enter the code Northwind sent to your phone" }), "Enter the code Northwind sent to your phone");
  for (const stand_in of ["Waiting for the requested run assistance.", "Awaiting operator response."]) {
    assert.equal(serviceMessage({ message: stand_in }), "");
  }
  assert.match(source, /\{message \? <p className="rr-g-second">\{message\}<\/p> : null\}/);
  // The words about Cancel stay directly above the buttons.
  assert.ok(source.indexOf("Cancel skips this code request") > source.indexOf("state.error ?"));
  const css = readFileSync(new URL("../../../../styles/grammar.css", import.meta.url), "utf8");
  assert.match(css, /\.rr-g-need-row:has\(> \.rr-g-need-action form\) \{ padding-bottom: var\(--pad-block\); \}/);
});
