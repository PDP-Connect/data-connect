// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Typed tables: one entry per member of each console state type. A new member
 * with no entry does not compile (`satisfies Record<…>`). An entry is the
 * scenes that show the member, or `{ none: why }` when no scene reaches it;
 * `scenes states` reports those as gaps (exit 1). Type-checked and tested by
 * apps/console/src/app/(console)/scene-coverage.test.ts.
 */

import type { FirstSyncOutcome } from "../../apps/console/src/app/(console)/connect/status/[connectionId]/first-sync-outcome.ts"
import type { SourceStatusRow } from "../../apps/console/src/app/(console)/lib/source-status-words.ts"
import type { SceneId } from "./scenes/index.ts"

type Entry = readonly SceneId[] | { readonly none: string }

export const coverage = {
  FirstSyncOutcome: {
    empty: ["first-sync-empty"],
    failed: ["first-sync-failed"],
    "needs-you": ["first-sync-needs-you"],
    partial: ["first-sync-partial-after-security-check"],
    paused: ["first-sync-paused"],
    revoked: ["first-sync-revoked"],
    running: ["first-sync-running"],
    worked: ["first-sync-worked"],
  } satisfies Record<FirstSyncOutcome["kind"], Entry>,
  // Pages an owner meets most. These states have no console type to key on, so the keys are listed here.
  Home: {
    "nothing connected": ["home-nothing-connected"],
    "one source healthy": ["home-one-healthy"],
    "one needs attention": ["home-one-needs-attention", "home-source-failed"],
    "many sources": ["home-many-sources"],
  } satisfies Record<string, Entry>,
  AddDataSource: {
    catalog: ["add-catalog"],
    "setup form, key kind": ["add-key-form"],
    "setup form, sign-in kind": { none: "Every username/password and browser sign-in connector answers \"can't be added here yet\" on a scene stack (no browser runtime); add-source-blocked shows that answer instead" },
    "wrong key rejected at the form": { none: "The scene step list has no form submit; the page after a rejected key is row-16-key-rejected" },
    "setup in progress": ["add-setup-in-progress"],
  } satisfies Record<string, Entry>,
  Settings: {
    "remote access off": { none: "The scene server does not start DataConnect's background service, so Remote access shows \"background service isn't running\" (settings-default)" },
    "remote access on": { none: "Needs the background service (the remote-access embedding); a scene server has none, and a direct write would not be an honest state" },
    "earlier setup found": { none: "Needs the same background service" },
    "service not running": ["settings-default"],
    "other sections": ["settings-sections"],
  } satisfies Record<string, Entry>,
  Apps: {
    "none can read": ["apps-none"],
    "one app with a grant": { none: "A grant comes from an app's own sign-in and approval; no owner API makes one, and a direct write would not be an honest state" },
    "revoked grant": { none: "Needs a grant first" },
    "connect an app page": ["apps-connect-an-app"],
  } satisfies Record<string, Entry>,
  SignInHelper: {
    "waiting for a password": ["helper-waiting-for-password"],
    "waiting for a security code": ["helper-waiting-for-security-code"],
    "browser lost": ["helper-browser-lost"],
  } satisfies Record<string, Entry>,
  SourceStatusRow: {
    1: { none: "Archived: needs a historical-archive source; no owner or runtime path makes one on a fresh server" },
    2: { none: "Never connected: a failed first sync lands in row 13 instead (see FOUND.md); setup_failed visibility not reached" },
    3: ["row-3-disconnected"],
    4: ["row-4-not-installed"],
    5: { none: "First sync without yield counts: the runtime always records counts for a scene run" },
    6: ["row-6-first-sync-zero"],
    7: { none: "Verified empty: needs trusted-empty collection facts; a DONE coverage claim was ignored (no run_coverage_version offered)" },
    8: ["row-8-waiting-for-code"],
    9: ["row-9-setup-in-progress"],
    10: ["row-10-paused"],
    11: ["row-11-syncing"],
    12: ["row-12-scheduled-503"],
    13: ["row-13-count-mismatch"],
    14: { none: "Missing optional data: needs a measured (non-grey) verdict; scene runs stay unmeasured (row 21)" },
    15: { none: "Some records stuck: needs pending detail gaps (DETAIL_COVERAGE lanes); not built yet" },
    16: ["row-16-some-did-not-come", "row-16-first-sync-503", "row-16-key-rejected"],
    17: ["row-17-idle-ten-days"],
    18: { none: "Imported: needs a manual upload source; the upload path is not in the scene format yet" },
    19: { none: "Up to date: needs a measured Healthy verdict; scene runs stay unmeasured (row 21)" },
    20: { none: "Synced (measured): needs a measured Healthy verdict; scene runs stay unmeasured (row 21)" },
    21: ["row-21-not-compared"],
    22: { none: "Not synced yet: an active source with no success; not reached" },
    23: { none: "Status not available (no owner state): the server always sends owner_state" },
    24: { none: "Status not available (final fallback): no server answer reaches it" },
  } satisfies Record<SourceStatusRow, Entry>,
} as const
