// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { sourceAppRecency } from "../app/(console)/sources/[connector]/source-app-recent.ts";

const row = (id: string, last_read_at: string | null, in_force = true) => ({
  first_issued_at: "2026-12-01T00:00:00Z",
  in_force,
  last_read_at,
  source: { connection_id: id },
});

test("the source ranks only its own active reads and can show the latest three before all", () => {
  const apps = [
    { name: "Never read here", sourceAccess: [row("this", null), row("other", "2026-12-05T22:00:00Z")] },
    { name: "First", sourceAccess: [row("this", "2026-12-05T18:00:00Z")] },
    { name: "Stopped", sourceAccess: [row("this", "2026-12-05T21:00:00Z", false)] },
    { name: "Third", sourceAccess: [row("this", "2026-12-05T15:00:00Z")] },
    { name: "Second", sourceAccess: [row("this", "2026-12-05T17:00:00Z")] },
  ];
  const result = sourceAppRecency(apps, "this");
  assert.deepEqual(result.slice(0, 3).map(({ app }) => app.name), ["First", "Second", "Third"]);
  assert.equal(result.length, 4);
  assert.deepEqual(sourceAppRecency(apps, "absent"), []);
});
