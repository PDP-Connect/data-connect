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
  assert.match(source, /onClick=\{handleCancel\}[^>]*>\s*Cancel\s*<\/Button>/);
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
