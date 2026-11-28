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
import { coverage, routesWithoutScene } from "../../../../../e2e/scenes/coverage.ts";
import { routeGate } from "../../../../../e2e/scenes/gates.ts";
import { scenes } from "../../../../../e2e/scenes/scenes/index.ts";
import { WORLD_IDS, WORLD_PAGES } from "../../../../../e2e/scenes/world/worlds.ts";

test("every console state member has scenes or a stated reason for none", () => {
  const ids = new Set<string>([...scenes.map((scene) => scene.id), ...WORLD_IDS]);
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

test("every console page is photographed by a scene or says why not", () => {
  const worlds = WORLD_IDS.map((id) => ({ id, pages: WORLD_PAGES, steps: [], title: id }));
  const gate = routeGate(new URL("../../../../..", import.meta.url).pathname, [...scenes, ...worlds], routesWithoutScene);
  const unexplained = gate.gaps.filter((row) => !row.none).map((row) => row.route);
  assert.deepEqual(unexplained, [], `pages with no scene and no reason: ${unexplained.join(", ")}`);
  assert.deepEqual(gate.stale, [], `reasons for pages that no longer exist: ${gate.stale.join(", ")}`);
  assert.deepEqual(gate.shownAnyway, [], `pages listed as unreached that a scene shows: ${gate.shownAnyway.join(", ")}`);
});
