// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { presentAppRegistrations, verifiedPresentationIdentity } from "../app/(console)/apps/app-presentation.ts";
import { removeUnusedApps } from "../app/(console)/apps/unused-apps.ts";
import type { AppAccess } from "../app/(console)/apps/app-access.ts";

function row(hrefId: string, lastRead: string | null, sources: string[], presentationIdentity?: string) {
  return { hrefId, lastRead, sources, state: "reading" as const,
    ...(presentationIdentity ? { presentationIdentity } : {}) };
}

test("verified registrations of one website and name form a display row with a union of sources", () => {
  const identity = verifiedPresentationIdentity("https://service.example", "Example", false);
  const rows = [row("old", "2026-12-01T00:00:00Z", ["Mail"], identity), row("new", "2026-12-05T00:00:00Z", ["Files"], identity)];
  assert.deepEqual(presentAppRegistrations(rows), [{
    hrefId: "new", lastRead: "2026-12-05T00:00:00Z", lastLooked: null, sources: ["Files", "Mail"],
    searchText: "",
    earlier: [{ hrefId: "old", lastRead: "2026-12-01T00:00:00Z" }],
  }]);
});

test("a group shows the newest look of any registration, which need not be the one that read last", () => {
  const identity = verifiedPresentationIdentity("https://service.example", "Example", false);
  const rows = [
    { ...row("old", "2026-12-01T00:00:00Z", ["Mail"], identity), lastLooked: "2026-12-07T00:00:00Z" },
    { ...row("new", "2026-12-05T00:00:00Z", ["Files"], identity), lastLooked: "2026-12-06T00:00:00Z" },
    { ...row("never", null, [], identity), lastLooked: null },
  ];
  const [display] = presentAppRegistrations(rows);
  assert.equal(display?.hrefId, "new");
  assert.equal(display?.lastRead, "2026-12-05T00:00:00Z");
  assert.equal(display?.lastLooked, "2026-12-07T00:00:00Z");
});

test("a group's search text covers every registration, so grouping never hides an app from search", () => {
  const identity = verifiedPresentationIdentity("https://service.example", "Example", false);
  const rows = [
    { ...row("primary", "2026-12-05T00:00:00Z", ["Files"], identity), name: "Codex", place: "chatgpt.com" },
    { ...row("second", "2026-12-01T00:00:00Z", ["Mail"], identity), name: "Codex Terminal", place: "terminal.example" },
  ];
  const [display] = presentAppRegistrations(rows);
  assert.equal(display?.hrefId, "primary");
  const text = (display?.searchText ?? "").toLowerCase();
  assert.ok(text.includes("chatgpt.com"));
  assert.ok(text.includes("terminal.example"));
  assert.ok(text.includes("codex terminal"));
});

test("different names or verified websites stay apart; return-to-this-computer does not group", () => {
  const rows = [
    row("a", null, [], verifiedPresentationIdentity("https://service.example", "Example", false)),
    row("b", null, [], verifiedPresentationIdentity("https://other.example", "Example", false)),
    row("c", null, [], verifiedPresentationIdentity("https://service.example", "Other", false)),
    row("d", null, [], verifiedPresentationIdentity("https://service.example", "Example", true)),
    row("e", null, [], verifiedPresentationIdentity("https://service.example", "Example", true)),
  ];
  assert.equal(presentAppRegistrations(rows).length, 5);
});

test("presentation never combines mutation IDs; removing an earlier raw row selects exactly its registration", async () => {
  const identity = verifiedPresentationIdentity("https://service.example", "Example", false);
  const earlier = { ...row("old", null, ["Mail"], identity), clientIds: ["client-old"], grantIds: ["grant-old"] } as AppAccess;
  const current = { ...row("new", "2026-12-05T00:00:00Z", ["Files"], identity), clientIds: ["client-new"], grantIds: ["grant-new"] } as AppAccess;
  const [display] = presentAppRegistrations([earlier, current]);
  assert.deepEqual(display?.earlier, [{ hrefId: "old", lastRead: null }]);
  assert.equal("grantIds" in (display ?? {}), false);
  let clientIds: string[] | undefined;
  await removeUnusedApps([earlier], "keep", [], async (input) => {
    clientIds = input.client_ids;
    return { ok: true, message: null };
  });
  assert.deepEqual(clientIds, ["client-old"]);
  assert.deepEqual(current.grantIds, ["grant-new"]);
});
