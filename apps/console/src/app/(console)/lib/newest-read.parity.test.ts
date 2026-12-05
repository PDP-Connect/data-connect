// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { newestKnownRead } from "../apps/grant-packages/last-read.ts";
import { groupGrantAccessByApp } from "../apps/app-access.ts";
import { newestAppRead } from "../components/views/home-activity.ts";
import type { AppAccess as Registration } from "./ref-client.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");

/** One app whose grants were read at the given times (null: never read), as the Apps list and Home each see it. */
function app(reads: (string | null)[]): { registration: Registration; grants: { grant_id: string; last_at: string | null }[] } {
  const sources = reads.map((last_read_at, index) => ({
    source: { kind: "connector" as const, id: "gmail", connector_id: "gmail", connection_id: `mail-${index}` },
    kinds: ["messages"],
    in_force: true,
    first_issued_at: "2026-01-01T00:00:00Z",
    expires_at: null,
    stopped_at: null,
    stopped_reason: null,
    last_read_at,
    grant_ids: [`g${index}`],
    active_grant_ids: [`g${index}`],
    package_ids: [],
  }));
  return {
    registration: { client_id: "one", client_name: "ChatGPT", return_host: "chatgpt.com", returns_to_this_computer: false, domain_control_verified: false, reads_last_7_days: 0, sources },
    grants: reads.map((last_at, index) => ({ grant_id: `g${index}`, last_at })),
  };
}

test("Home and the Apps list pick the same latest read for the same input", () => {
  const cases: [string, (string | null)[]][] = [
    ["a real read and a future one a minute ahead", ["2026-12-05T11:00:00Z", "2026-12-05T12:01:00Z"]],
    ["a real read and a future one a day ahead", ["2026-12-05T11:00:00Z", "2026-12-06T13:00:00Z"]],
    ["only a future read", ["2026-12-05T12:30:00Z"]],
    ["an unread grant beside a real read", [null, "2026-12-05T11:00:00Z"]],
    ["mixed precision in the same second", ["2026-12-05T10:00:00Z", "2026-12-05T10:00:00.100Z"]],
    ["a read exactly now", ["2026-12-05T11:00:00Z", "2026-12-05T12:00:00Z"]],
    ["nothing read", [null, null]],
  ];
  for (const [name, reads] of cases) {
    const { registration, grants } = app(reads);
    const [projected] = groupGrantAccessByApp([registration], NOW);
    const home = projected ? newestAppRead([projected], NOW)?.at ?? null : null;
    const apps = newestKnownRead(grants, new Set(grants.map((grant) => grant.grant_id)), NOW);
    assert.equal(apps, home, name);
  }
});
