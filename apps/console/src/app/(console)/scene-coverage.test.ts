// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The scene tool's coverage tables (e2e/scenes/coverage.ts) are typed as one
 * entry per member of each console state type, so this import makes
 * `types:check` fail when a state member has no entry. The test adds what a
 * type cannot say: every entry names real scenes or says why there is none.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { coverage } from "../../../../../e2e/scenes/coverage.ts";
import { scenes } from "../../../../../e2e/scenes/scenes/index.ts";

test("every console state member has scenes or a stated reason for none", () => {
  const ids = new Set<string>(scenes.map((scene) => scene.id));
  for (const [type, table] of Object.entries(coverage)) {
    for (const [member, entry] of Object.entries(table as Record<string, unknown>)) {
      if (Array.isArray(entry)) {
        assert.ok(entry.length > 0, `${type}.${member}: empty list; give a scene or { none: why }`);
        for (const id of entry) assert.ok(ids.has(id), `${type}.${member}: unknown scene ${id}`);
      } else {
        const why = (entry as { none?: unknown }).none;
        assert.ok(typeof why === "string" && why.length > 10, `${type}.${member}: say why no scene reaches it`);
      }
    }
  }
});
