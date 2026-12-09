// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Whole-list worlds: the Data sources list and Sync history with several sources. */

import { defineScene, type SceneStep } from "../scene-types.ts"
import { failedDone, skip, steam, steamRun, venmo, venmoSecurityCheck } from "./kit.ts"
import { done, record } from "../scene-types.ts"

/** Add a static-secret source with one made-up record per stream. */
const auto = (key: string, as: string): SceneStep => ({ as, connect: key, first: "auto" })

const FIFTEEN = ["amazon", "chase", "doordash", "github", "gmail", "groupme", "heb", "jellyfin", "notion", "oura", "readwise", "reddit", "usaa", "venmo", "ynab"]

export const listScenes = [
  defineScene({
    id: "sources-one",
    journey: "data-sources",
    pages: [{ expect: "Steam", path: "/data-sources" }],
    step: 1,
    steps: [steam("a", steamRun(2))],
    title: "Data sources: one source",
  }),
  defineScene({
    id: "sources-mixed-six",
    journey: "data-sources",
    pages: [{ expect: "Paused", path: "/data-sources" }],
    step: 2,
    steps: [
      steam("a", steamRun(2)),
      auto("github", "b"),
      venmo("c", { answers: { req_security_check: "leave" }, messages: [venmoSecurityCheck, done(0)] }),
      steam("d", steamRun(1), "Steam (old account)"),
      { on: "d", owner: "pause" },
      auto("ynab", "e"),
      { on: "e", owner: "revoke" },
      auto("readwise", "f"),
    ],
    title: "Data sources: six sources in mixed states",
  }),
  defineScene({
    id: "sources-seventeen-two-same-name",
    journey: "data-sources",
    pages: [{ expect: "Steam", path: "/data-sources" }],
    step: 3,
    steps: [steam("a", steamRun(2)), steam("b", steamRun(1)), ...FIFTEEN.map((key, i) => auto(key, `s${i}`))],
    title: "Data sources: seventeen sources, two Steam accounts with the same name",
  }),
  defineScene({
    id: "sources-needs-install",
    journey: "data-sources",
    pages: [{ expect: "Reinstall", path: "/data-sources" }],
    step: 4,
    steps: [steam("a", steamRun(2)), auto("github", "b"), { uninstall: "b" }],
    title: "Data sources: one source needs its program installed again",
  }),
  defineScene({
    id: "sources-reinstall-group",
    title: "Today and Data sources: two sources need installing again",
    steps: [steam("a", steamRun(2)), auto("github", "b"), { uninstall: "a" }, { uninstall: "b" }],
    pages: [
      { expect: "2 data sources need installing again.", name: "home", path: "/" },
      { expect: "2 data sources need installing again.", name: "sources", path: "/data-sources" },
    ],
  }),
  defineScene({
    id: "home-needs-four-sources",
    title: "Today: four sources need installing again, with three named separately",
    steps: [
      steam("first", steamRun(2)),
      { clock: "+1m" },
      auto("github", "second"),
      { clock: "+1m" },
      auto("ynab", "third"),
      { clock: "+1m" },
      steam("fourth", steamRun(2), "Family", "76561190000000002"),
      { uninstall: "first" },
      { uninstall: "second" },
      { uninstall: "third" },
      { uninstall: "fourth" },
    ],
    pages: [{
      expect: "4 data sources need installing again.",
      also: ["Steam", "GitHub", "YNAB", "and 1 more"].map(text => ({ in: "Needs you", text })),
      name: "home",
      path: "/",
    }],
  }),
  defineScene({
    id: "history-empty",
    journey: "sync-history",
    pages: [{ expect: "Sync history", path: "/sync-history" }],
    step: 1,
    steps: [],
    title: "Sync history: nothing yet",
  }),
  defineScene({
    id: "activity-empty",
    journey: "sync-history",
    pages: [{ expect: "No app has read your data yet", name: "audit", path: "/activity" }],
    step: 1,
    steps: [steam("a", steamRun(2))],
    title: "Activity: one source synced, no app has read anything yet",
  }),
  defineScene({
    id: "activity-no-sources",
    journey: "sync-history",
    pages: [{ expect: "Activity", name: "audit", path: "/activity" }],
    step: 0,
    steps: [],
    title: "Activity: nothing connected at all",
  }),
  defineScene({
    id: "history-today",
    journey: "sync-history",
    pages: [{ expect: "Steam", path: "/sync-history" }],
    step: 2,
    steps: [steam("a", steamRun(3)), { run: "a", script: steamRun(1, [], "failed"), via: "owner" }],
    title: "Sync history: two syncs today, one failed",
  }),
  defineScene({
    id: "history-mixed-week",
    journey: "sync-history",
    pages: [{ expect: "Steam", path: "/sync-history" }],
    step: 3,
    steps: [
      { clock: "-6d" },
      steam("a", steamRun(3)),
      venmo("v", { messages: [venmoSecurityCheck, record("profile", "u_scene_owner", { id: "u_scene_owner", username: "sam-rivera" }), done(1)] }),
      { clock: "+1d" },
      { run: "a", script: steamRun(3), via: "owner" },
      { clock: "+1d" },
      { run: "a", script: steamRun(2, [skip("friends", "steam_optional_resource_unavailable", "friends list is private")]), via: "schedule" },
      { clock: "+1d" },
      { run: "a", script: steamRun(1, [], "failed"), via: "owner" },
      { clock: "+1d" },
      { run: "v", script: { messages: [failedDone("session_expired", "Venmo ended the session")] }, via: "owner" },
      { clock: "+1d" },
      { run: "a", script: steamRun(4), via: "owner" },
      { clock: "+1d" },
    ],
    title: "Sync history: a mixed week, two sources",
  }),
  defineScene({
    id: "updates-ready-same-name",
    journey: "data-sources",
    pages: [
      { expect: "You have two Steam accounts", name: "sources", path: "/data-sources" },
      { expect: "1.0.0 → 2.0.0", name: "updates", path: "/settings/data-source-updates" },
    ],
    steps: [
      steam("a", steamRun(2)),
      steam("b", steamRun(2), undefined, "76561190000000002"),
      { catalog: [{ available: "2.0.0", connector: "steam", installed: "1.0.0" }] },
    ],
    title: "Data sources: a newer Steam is available, two Steam sources with the same name",
  }),
  defineScene({
    id: "updates-ready-four-sources",
    journey: "data-sources",
    pages: [
      { expect: "You have four Steam accounts", name: "sources", path: "/data-sources" },
      { expect: "1.0.0 → 2.0.0", name: "updates", path: "/settings/data-source-updates" },
    ],
    steps: [
      steam("a", steamRun(2)),
      steam("b", steamRun(2), undefined, "76561190000000002"),
      steam("c", steamRun(2), undefined, "76561190000000003"),
      steam("d", steamRun(2), undefined, "76561190000000004"),
      { catalog: [{ available: "2.0.0", connector: "steam", installed: "1.0.0" }] },
    ],
    title: "Data sources: a newer Steam is available, four sources of the same name",
  }),
] as const
