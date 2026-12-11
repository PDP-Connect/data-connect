// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { buildSchedulerPushText } from "../server/web-push-notifications.ts";

for (const interaction of [undefined, { kind: "credentials", message: "Payroll staging" }]) {
  test(`scheduler ${interaction ? "interaction" : "escalation"} text never uses an owner-entered label`, () => {
    const text = buildSchedulerPushText({ display_name: "Payroll staging", connector_display_name: "Example service", connector_id: "example" }, interaction);
    assert.equal(text.title, "Example service needs you");
    assert.equal(text.body, interaction ? "Open DataConnect to finish signing in." : "Open DataConnect to continue this sync.");
    assert.doesNotMatch(`${text.title} ${text.body}`, /Payroll staging/);
    const fallback = buildSchedulerPushText({ display_name: "Payroll staging", connector_id: "example" }, interaction);
    assert.equal(fallback.title, "example needs you");
    assert.doesNotMatch(`${fallback.title} ${fallback.body}`, /Payroll staging/);
  });
}

test("server bootstrap's inline scheduler does not substitute private summary labels", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../server/index.ts", import.meta.url), "utf8");
  const scheduler = source.slice(source.indexOf("function createReferenceSchedulerManager("));
  assert.doesNotMatch(scheduler, /formatConnectionDisplayName\(summary\.display_name/);
  assert.doesNotMatch(scheduler, /formatConnectionDisplayName\(source\?\.display_name/);
});
