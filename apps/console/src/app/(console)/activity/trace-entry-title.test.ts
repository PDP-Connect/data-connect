// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SpineEvent, TraceSummary } from "../lib/ref-client.ts";
import { traceAppName, traceEntryReadFacts, traceEntryTitle } from "./trace-entry-title.ts";

test("an app's read titles the entry as an app read, also when the server records the owner as actor", () => {
  // Seen on a live instance: owner-session reads through the console carry actor_type "subject" and a client_id.
  assert.deepEqual(traceEntryTitle({ actor_type: "subject", client_id: "dataconnect-console", event_type: "query.received" }), {
    actor: "An app",
    kind: "Data read",
    title: "An app read your data",
  });
  assert.equal(
    traceEntryTitle({ actor_type: "client", client_id: null, event_type: "disclosure.served" }).title,
    "An app read your data"
  );
});

for (const [name, displayedName] of [
  ["DataConnect web pages", "DataConnect web pages"],
  ["W".repeat(500), `${"W".repeat(59)}…`],
  [null, "An app"],
] as const) {
  test(`Activity names the app independently of the data source (name length ${name?.length ?? 0})`, () => {
    const summary = {
      actor_id: null,
      actor_type: null,
      client: { client_id: "dataconnect-console", client_name: name, registration_mode: null },
      client_id: "dataconnect-console",
      event_count: 1,
      failure: null,
      first_at: "2026-11-25T00:00:00Z",
      grant_id: null,
      kinds: [],
      last_at: "2026-11-25T00:00:00Z",
      object: "trace_summary",
      request_id: null,
      run_id: null,
      source: { id: "cedar-notebook", kind: "connector" },
      status: "succeeded",
      trace_id: "trace-1",
    } satisfies TraceSummary;
    const appName = traceAppName(summary);
    assert.equal(appName, displayedName);
    assert.equal(
      traceEntryTitle({ actor_type: "subject", client_id: "dataconnect-console", event_type: "query.received" }, null, appName).title,
      `${displayedName} read your data`
    );
  });
}

test("a device entry names the device", () => {
  assert.equal(
    traceEntryTitle({ actor_type: "device", client_id: null, event_type: "pdpp.subscription.verify" }).title,
    "A device: device login"
  );
});

test("a token Activity row names credential issuance and revocation, not a session", () => {
  const issued = traceEntryTitle({
    actor_type: "authorization_server",
    client_id: "client-1",
    event_type: "token.issued",
  });
  assert.deepEqual(issued, {
    actor: "An app",
    kind: "Credential issued",
    title: "An app: credential issued",
  });
  assert.equal(
    traceEntryTitle({
      actor_type: "authorization_server",
      client_id: "client-1",
      event_type: "token.revoked",
    }).title,
    "An app: credential revoked"
  );
});

test("RAISE-RULES 2: with no actor the title says what happened and never reads 'Activity read your data'", () => {
  const read = traceEntryTitle({ actor_type: "runtime", client_id: null, event_type: "disclosure.served" });
  assert.equal(read.actor, null);
  assert.equal(read.title, "Your data was read");
  assert.equal(traceEntryTitle({ actor_type: "authorization_server", client_id: null, event_type: "grant.issued" }).title, "Access granted");
  assert.equal(traceEntryTitle(null).title, "Activity");
});

test("read facts name the source, kind, and count only when each is present", () => {
  const full = {
    actor_id: "client-1",
    actor_type: "client",
    client_id: "client-1",
    data: { query_shape: "record_list", record_count: 120, source: { id: "spotify", kind: "connector" } },
    event_id: "event-1",
    event_type: "disclosure.served",
    stream_id: "top_artists",
  } as unknown as SpineEvent;
  assert.equal(traceEntryReadFacts([full], true), "120 Spotify top artists");
  assert.equal(traceEntryReadFacts([{ ...full, data: { ...full.data, record_count: 1 } }], true), "1 record of Spotify top artists");

  // Missing source: the kind and count stay, no data source is named.
  const noSource = { ...full, data: { record_count: 7 } } as SpineEvent;
  assert.equal(traceEntryReadFacts([noSource], true), "7 top artists");

  const partial = { ...full, data: { record_count: 4 }, stream_id: null } as SpineEvent;
  assert.equal(traceEntryReadFacts([partial], true), "4 records");
  assert.equal(traceEntryTitle(full, traceEntryReadFacts([full], true)).title, "An app read 120 Spotify top artists");
  const oneRedditComment = {
    ...full,
    data: { record_count: 1, source: { id: "reddit", kind: "connector" } },
    stream_id: "comments",
  } as SpineEvent;
  assert.equal(traceEntryReadFacts([oneRedditComment], true), "1 record of Reddit comments");
  assert.equal(
    traceEntryTitle({ ...full, actor_type: "runtime", client_id: null }, traceEntryReadFacts([full], true)).title,
    "Read 120 Spotify top artists"
  );
});

test("read facts never name a kind as read when the event served no records", () => {
  // Seen on a live instance: a kind's description read (stream_metadata) carries a source and a
  // kind but no record_count; "An app read Reddit Comments" would claim records were read.
  const metadataOnly = {
    actor_type: "subject",
    client_id: "dataconnect-console",
    data: { query_shape: "stream_metadata", relationship_count: 0, source: { id: "reddit", kind: "connector" }, view_count: 2 },
    event_type: "disclosure.served",
    stream_id: "comments",
  } as unknown as SpineEvent;
  assert.equal(traceEntryReadFacts([metadataOnly], true), null);
  assert.equal(traceEntryTitle(metadataOnly, traceEntryReadFacts([metadataOnly], true)).title, "An app read your data");
});

test("read facts speak for the whole entry only when they can", () => {
  const read = {
    actor_type: "client",
    client_id: "client-1",
    data: { record_count: 3, source: { id: "spotify", kind: "connector" } },
    event_type: "disclosure.served",
    stream_id: "top_artists",
  } as unknown as SpineEvent;
  // Two reads in one entry: one read's count is not the entry's count.
  assert.equal(traceEntryReadFacts([read, { ...read, stream_id: "saved_tracks" }], true), null);
  // More events on a later page: the loaded read may not be the only one.
  assert.equal(traceEntryReadFacts([read], false), null);
});
