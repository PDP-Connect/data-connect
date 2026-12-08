// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { newestKnownRead } from "../apps/grant-packages/last-read.ts";
import { groupGrantAccessByApp } from "../apps/app-access.ts";
import { applyAppReading } from "../apps/app-reading.ts";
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

/** The same app registered twice, one row each on the one source connection, read at the given times. */
function twoRegistrationsOneSource(first: string | null, second: string | null): { registrations: Registration[]; grants: { grant_id: string; last_at: string | null }[] } {
  const one = app([first]);
  const two = app([second]);
  const source = (from: Registration, grantId: string) => ({ ...from.sources[0]!, source: { ...from.sources[0]!.source, connection_id: "mail" }, grant_ids: [grantId], active_grant_ids: [grantId] });
  return {
    registrations: [{ ...one.registration, sources: [source(one.registration, "g0")] }, { ...two.registration, sources: [source(two.registration, "g1")] }],
    grants: [{ grant_id: "g0", last_at: first }, { grant_id: "g1", last_at: second }],
  };
}

test("two reads of one source connection, one real and one future, are the same latest read on Home, the app and the Apps list", () => {
  for (const [name, first, second] of [
    ["real, then future", "2026-12-05T11:00:00Z", "2026-12-05T12:01:00Z"],
    ["future, then real", "2026-12-05T12:01:00Z", "2026-12-05T11:00:00Z"],
    ["real, then a day ahead", "2026-12-05T11:00:00Z", "2026-12-06T13:00:00Z"],
    ["both real, mixed precision", "2026-12-05T10:00:00Z", "2026-12-05T10:00:00.100Z"],
  ] as const) {
    const { registrations, grants } = twoRegistrationsOneSource(first, second);
    const [projected] = groupGrantAccessByApp(registrations, NOW);
    assert.ok(projected, name);
    assert.equal(projected.sourceAccess.length, 1, `${name}: one merged source row`);
    const home = newestAppRead([projected], NOW)?.at ?? null;
    const apps = newestKnownRead(grants, new Set(grants.map((grant) => grant.grant_id)), NOW);
    assert.equal(home, apps, name);
    assert.notEqual(home, null, `${name}: a real read was not lost`);
    // The app's own last read is that same read, so nothing sorts or shows another one.
    assert.equal(projected.lastRead, apps, name);
    assert.equal(projected.sourceAccess[0]?.last_read_at, apps, name);
  }
});

test("reading history from the server is filtered by the same rule before Home or the app list sees it", () => {
  const { registrations } = twoRegistrationsOneSource(null, null);
  const [projected] = groupGrantAccessByApp(registrations, NOW);
  assert.ok(projected);
  const day = (last_at: string) => ({
    day: "2026-12-05", client_id: "one", reads: 1, across_sources: 0, last_at, permission_refusals: 0,
    sources: [{ source_id: "gmail", source_kind: "connector", connection_id: "mail", reads: 1, records: 1, last_at }],
  });
  const read = applyAppReading(projected, [day("2026-12-05T11:00:00Z"), day("2026-12-05T12:01:00Z")] as never, NOW);
  assert.equal(read.lastRead, "2026-12-05T11:00:00Z");
  assert.equal(read.sourceAccess[0]?.last_read_at, "2026-12-05T11:00:00Z");
  assert.equal(newestAppRead([read], NOW)?.at, "2026-12-05T11:00:00Z");
  // Only a future read: the app has not read, rather than read in the future.
  const none = applyAppReading(projected, [day("2026-12-05T12:01:00Z")] as never, NOW);
  assert.equal(none.lastRead, null);
  assert.equal(none.sourceAccess[0]?.last_read_at, null);
});
