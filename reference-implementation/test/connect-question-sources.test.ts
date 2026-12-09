// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";

import { approveGrant, getPendingConsent, initiateGrant, parsePendingConsentRequestUri } from "../server/auth.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { gmailManifest, startPeopleWorld } from "./helpers/people/world.ts";

test("Connect questions use two or more live records visible to this exact registration and person", async (t) => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const world = await startPeopleWorld();
  try {
    const person = world.people.A;
    const a = actAs(world, personActor(world, "A"));
    const b = actAs(world, personActor(world, "B"));
    const path = `/_ref/app-access/connect-questions?client_id=${person.app.clientId}&time_zone=America%2FLos_Angeles&language=en-US`;
    assert.deepEqual(await a.as(path).then(({ body }) => body), { data: [] }, "one record is ineligible");

    const recent = "2026-11-24T10:00:00Z";
    async function ingest(key: string, eventAt: string, copiedAt: string, count = 1) {
      const lines = Array.from({ length: count }, (_, index) => {
        const recordKey = count === 1 ? key : `${key}_${index}`;
        return JSON.stringify({
          data: { id: recordKey, received_at: eventAt, subject: "another message", thread_id: "t_a" },
          emitted_at: copiedAt,
          key: recordKey,
        });
      });
      const response = await fetch(`${world.rsUrl}/v1/ingest/messages?${new URLSearchParams({
        connector_id: person.connectorId,
        connector_instance_id: person.connectionId,
      })}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${person.ownerToken}`, "Content-Type": "application/x-ndjson" },
        body: `${lines.join("\n")}\n`,
      });
      assert.equal(response.status, 200);
    }
    const old = new Date(Math.min(now - 30 * 86_400_000, Date.parse("2026-04-02T00:00:00Z"))).toISOString();
    await ingest("message_a_old", old, recent);
    const longAgo = await a.as(path);
    assert.equal(longAgo.status, 200);
    assert.deepEqual(longAgo.body, {
      data: [{ connectionId: person.connectionId, label: "messages", newest: Math.max(Date.parse(old), Date.parse("2026-04-01T00:00:00Z")), eventLastWeek: false }],
    }, "copying an old record recently cannot make it a recent event");

    await ingest("message_a_recent", recent, recent);
    assert.deepEqual(await a.as(path).then(({ body }) => body), {
      data: [{ connectionId: person.connectionId, label: "messages", newest: Date.parse(recent), eventLastWeek: false }],
    }, "today’s event does not make last week eligible");

    for (const [key, eventAt, description] of [
      ["calendar_day", "2026-11-22", "a written Sunday stays in this week"],
      ["wall_time", "2026-11-22T00:30:00", "a zone-less Sunday at 00:30 keeps its written day"],
      ["unreadable", "2026-11-20T24:00:00", "an unreadable event cannot prove last week"],
    ] as const) {
      await ingest(`message_a_${key}`, eventAt, recent);
      assert.deepEqual(await a.as(path).then(({ body }) => body), {
        data: [{ connectionId: person.connectionId, label: "messages", newest: Date.parse(recent), eventLastWeek: false }],
      }, description);
    }

    await ingest("message_a_week_start", "2026-11-22T08:00:00Z", recent);
    assert.deepEqual(await a.as(path).then(({ body }) => body), {
      data: [{ connectionId: person.connectionId, label: "messages", newest: Date.parse(recent), eventLastWeek: false }],
    }, "Sunday midnight starts this week for the Pacific US reader");
    const ukPath = `/_ref/app-access/connect-questions?client_id=${person.app.clientId}&time_zone=Europe%2FLondon&language=en-GB`;
    assert.deepEqual(await a.as(ukPath).then(({ body }) => body), {
      data: [{ connectionId: person.connectionId, label: "messages", newest: Date.parse(recent), eventLastWeek: true }],
    }, "Sunday belongs to last week for the UK reader");

    // Put more than one page of this-week candidates before the qualifying instant.
    await ingest("message_a_first_page", "2026-11-22T00:30:00", recent, 129);
    await ingest("message_a_last_week", " 2026-11-22T00:30:00Z", recent);
    assert.deepEqual(await a.as(path).then(({ body }) => body), {
      data: [{ connectionId: person.connectionId, label: "messages", newest: Date.parse(recent), eventLastWeek: true }],
    }, "the same clock with a zone is Saturday in Pacific time, even after a full page of civil Sundays");
    assert.deepEqual(await b.as(path).then(({ body }) => body), { data: [] });

    const registration = await a.as("/oauth/register", {
      method: "POST",
      body: { client_name: "Recent mail", grant_types: ["authorization_code"], redirect_uris: ["http://127.0.0.1:9/callback"], token_endpoint_auth_method: "none" },
    });
    assert.equal(registration.status, 201);
    const { client_id } = registration.body as { client_id: string };
    const started = await initiateGrant({
      client_id,
      authorization_details: [{
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        source: { id: gmailManifest().source.id, kind: "connector" },
        streams: [{
          fields: ["id", "received_at", "subject"],
          instance_ids: [person.connectionId],
          name: "messages",
          time_range: { since: new Date(now - 2 * 86_400_000).toISOString() },
        }],
        type: "https://pdpp.dev/data-access",
      }],
    });
    const code = parsePendingConsentRequestUri(started.request_uri);
    assert.ok(code);
    const review = await getPendingConsent(code, { finalizeReview: true, subjectId: person.subject });
    const approved = await approveGrant(code, person.subject, { approval_review_revision: review?.reviewRevision });
    const published = await fetch(`${world.rsUrl}/v1/streams/messages/records`, {
      headers: { Authorization: `Bearer ${approved.token}` },
    });
    assert.equal(published.status, 200);
    const readable = await published.json() as { data: unknown[] };
    assert.equal(readable.data.length, 1, "the app can read only one of the stored records");
    const bounded = await a.as(`/_ref/app-access/connect-questions?client_id=${client_id}`);
    assert.equal(bounded.status, 200);
    assert.deepEqual(bounded.body, { data: [] });
  } finally {
    await world.close();
  }
});
