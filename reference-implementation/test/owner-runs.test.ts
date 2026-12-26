// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person's own agent learns about syncs (`server/routes/owner-runs.ts`), over the real server with
 * two people on it: how one sync went and why, the list of a connection's syncs, stopping one, and that it is
 * the same answer the signed-in page gets. SQLite, and PostgreSQL when PDPP_TEST_POSTGRES_URL names a dedicated server.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { emitSpineEvent } from "../lib/spine.ts";
import { sqlAll } from "../server/stores/people-store.ts";
import { actAs, type ActorResponse, credentialActor, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
const A = () => world.people.A;
const B = () => world.people.B;
const agentOf = (id: "A" | "B") => actAs(world, credentialActor(id, world.people[id].subject, "owner_token"));
const pageOf = (id: "A" | "B") => actAs(world, personActor(world, id));

/** A text only the question holds: it must never leave with an answer. */
const QUESTION = "Type the code 481516 sent to ada@example.test";
const SOURCE_TEXT = "auth_failed: 401 for ada@example.test";

interface AgentRun {
  cause: { action: string | null; needs_person: boolean; reason: string | null; sentence: string } | null;
  completed_at: string | null;
  connection_id: string | null;
  failure: { message: string | null; source_message: string | null } | null;
  links: { cancel?: string; page: string; runs?: string; self: string };
  missing: { retryable: boolean; stream: string | null }[];
  records: number | null;
  run_id: string;
  status: string;
  trigger: string | null;
  waiting_for_person: { answer_at: string; kind: string; since: string | null } | null;
}
interface AgentRunList { data: AgentRun[]; has_more: boolean; next_cursor: string | null }

const run = (response: ActorResponse) => response.body as AgentRun;
const list = (response: ActorResponse) => response.body as AgentRunList;
const errorOf = (response: ActorResponse) => (response.body as { error: { code: string } }).error.code;

async function runEvent(runId: string, type: string, status: string, data: Record<string, unknown> = {}, connection = A().connectionId): Promise<void> {
  await emitSpineEvent({
    actor_id: A().connectorId, actor_type: "runtime",
    data: { connection_id: connection, connector_instance_id: connection, source: { id: A().connectorId, kind: "connector" },
      ...(type === "run.started" ? { boot_epoch: "11111111-1111-4111-8111-111111111111", seq: 1 } : {}), ...data },
    event_type: type, object_id: runId, object_type: "run", run_id: runId, status,
    ...(typeof data.interaction_id === "string" ? { interaction_id: data.interaction_id } : {}),
  });
}

async function historyRow(runId: string, status: string, at: string, extra: { connection?: string; error?: string; gaps?: unknown; reason?: string; source?: unknown } = {}): Promise<void> {
  // The events of a run write a row of their own.
  await sqlAll("DELETE FROM run_history WHERE run_id = ? AND connector_instance_id = ? RETURNING run_id", [runId, extra.connection ?? A().connectionId]);
  await sqlAll(
    `INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted, started_at, completed_at,
      trigger_kind, failure_reason, error, connector_error_json, known_gaps_json)
      VALUES (?, ?, ?, '{}', ?, 7, ?, ?, 'scheduled', ?, ?, ?, ?) RETURNING run_id`,
    [runId, extra.connection ?? A().connectionId, A().connectorId, status, at, status === "running" ? null : at,
      extra.reason ?? null, extra.error ?? null, extra.source === undefined ? null : JSON.stringify(extra.source), JSON.stringify(extra.gaps ?? [])],
  );
}

/** Status and body, without the id that was asked for and the ids of the request itself. */
function shape(response: ActorResponse, id: string) {
  return { body: response.text.split(id).join("<id>").replace(/"(request_id|trace_id)":"[^"]*"/gu, '"$1":"<x>"'), status: response.status };
}

before(async () => {
  world = await startPeopleWorld();
  await runEvent("run_refused", "run.started", "started");
  await runEvent("run_refused", "run.failed", "failed", { connector_error_message: SOURCE_TEXT, failure_reason: "connector_reported_failed", reason: "connector_reported_failed" });
  await historyRow("run_refused", "failed", "2026-11-03T10:00:00.000Z", { error: SOURCE_TEXT, reason: "connector_reported_failed", source: { code: "auth_failed", message: SOURCE_TEXT } });
  await historyRow("run_partly", "succeeded", "2026-11-02T10:00:00.000Z", { gaps: [{ kind: "coverage", reason: "unavailable", recovery_hint: { retryable: true }, stream: "messages" }] });
  await historyRow("run_stopped", "cancelled", "2026-11-01T10:00:00.000Z", { reason: "owner_cancelled" });
  await historyRow("run_free_text", "failed", "2026-10-31T10:00:00.000Z", { reason: "no such file /home/ada/secret.json" });
  await historyRow("run_of_b", "succeeded", "2026-11-03T11:00:00.000Z", { connection: B().connectionId });
});
after(async () => { await world.close(); });

test("an agent reads why a sync stopped, in the words of the page and with a code to compare", async () => {
  const response = await agentOf("A").rs("/v1/owner/runs/run_refused");
  assert.equal(response.status, 200, response.text);
  const body = run(response);
  assert.equal(body.status, "failed");
  assert.equal(body.connection_id, A().connectionId);
  assert.equal(body.records, 7);
  assert.equal(body.trigger, "scheduled");
  assert.deepEqual(body.cause, { action: "Sign in again", needs_person: true, reason: "connector_reported_failed", sentence: "The data source didn’t accept the sign-in." });
  assert.equal(body.waiting_for_person, null);
  assert.equal(body.links.self, "/v1/owner/runs/run_refused");
  assert.match(body.links.page, /\/sync-history\/run_refused$/u);
  assert.ok(!response.text.includes("/_ref/"), "an agent is sent to no page-only address");

  const page = await pageOf("A").as("/_ref/runs/run_refused");
  assert.equal(page.status, 200, page.text);
  const seen = page.body as { completed_at: string; failure: { connector_error_message: string; message: string | null }; status: string };
  assert.equal(body.status, seen.status);
  assert.equal(body.completed_at, seen.completed_at);
  assert.deepEqual(body.failure, { message: seen.failure.message, source_message: seen.failure.connector_error_message }, "the same texts as the page");
});

test("a finished sync has no cause, and a sync of which only events are stored is answered too", async () => {
  const body = run(await agentOf("A").rs(`/v1/owner/runs/${A().runs.finished}`));
  assert.equal(body.status, "completed");
  assert.equal(body.cause, null);
  assert.equal(body.failure, null);
  assert.equal(body.connection_id, A().connectionId, "a finished sync still names its connection");
  assert.equal(body.records, 1);
  await runEvent("run_events_only", "run.started", "started");
  await runEvent("run_events_only", "run.completed", "completed");
  await sqlAll("DELETE FROM run_history WHERE run_id = ? RETURNING run_id", ["run_events_only"]);
  const bare = run(await agentOf("A").rs("/v1/owner/runs/run_events_only"));
  assert.equal(bare.status, "completed");
  assert.equal(bare.records, null, "no stored count is not a count of 0");
});

test("a sync that waits for the person says so and where to answer, and never repeats the question", async () => {
  await runEvent("run_waits", "run.started", "started");
  assert.equal(run(await agentOf("A").rs("/v1/owner/runs/run_waits")).waiting_for_person, null);
  const question = { interaction_id: "int_1", kind: "otp", message: QUESTION };
  await runEvent("run_waits", "run.interaction_required", "pending", question);
  await runEvent("run_waits", "run.assistance_requested", "pending", { ...question, assistance_request_id: "int_1", owner_action: "provide_value" });
  const waiting = await agentOf("A").rs("/v1/owner/runs/run_waits");
  const wait = run(waiting).waiting_for_person;
  assert.equal(run(waiting).status, "active");
  assert.equal(wait?.kind, "otp");
  assert.ok(wait?.since && Number.isFinite(Date.parse(wait.since)));
  assert.match(wait?.answer_at ?? "", /\/sync-history\/run_waits$/u);
  assert.ok(!waiting.text.includes("481516") && !waiting.text.includes("ada@example.test"), waiting.text);
  await runEvent("run_waits", "run.interaction_completed", "succeeded", { interaction_id: "int_1" });
  await runEvent("run_waits", "run.assistance_resolved", "succeeded", { assistance_request_id: "int_1" });
  assert.equal(run(await agentOf("A").rs("/v1/owner/runs/run_waits")).waiting_for_person, null, "answered");
});

test("the syncs of a connection are listed newest first, page by page, with the cause of each", async () => {
  const path = `/v1/owner/connections/${A().connectionId}/runs`;
  const all = await agentOf("A").rs(path);
  assert.equal(all.status, 200, all.text);
  // The world has syncs of today of its own; these four are older.
  const older = list(all).data.slice(-4);
  assert.ok(list(all).data.some((row) => row.run_id === A().runs.running && row.status === "active" && row.cause === null));
  assert.deepEqual(older.map((row) => [row.run_id, row.status]), [
    ["run_refused", "failed"], ["run_partly", "completed"], ["run_stopped", "cancelled"], ["run_free_text", "failed"],
  ]);
  const [refused, partly, stopped, freeText] = older;
  assert.equal(refused?.records, 7);
  assert.equal(refused?.cause?.sentence, "The data source didn’t accept the sign-in.");
  assert.deepEqual(partly?.missing, [{ retryable: true, stream: "messages" }]);
  assert.equal(partly?.cause, null);
  assert.deepEqual(stopped?.cause, { action: null, needs_person: false, reason: "owner_cancelled", sentence: "This sync was stopped." });
  assert.equal(freeText?.cause?.reason, null, "a stored reason that is free text is not a code");
  for (const secret of ["ada@example.test", "/home/ada", "run_of_b"]) assert.ok(!all.text.includes(secret), secret);
  // The one answer and the list agree.
  assert.deepEqual(run(await agentOf("A").rs("/v1/owner/runs/run_refused")).cause, refused?.cause);

  const first = list(await agentOf("A").rs(`${path}?limit=4`));
  assert.equal(first.has_more, true);
  const rest = list(await agentOf("A").rs(`${path}?limit=4&cursor=${encodeURIComponent(first.next_cursor ?? "")}`));
  assert.deepEqual([...first.data, ...rest.data].map((row) => row.run_id), list(all).data.map((row) => row.run_id));
  assert.equal(rest.has_more, false);
  for (const query of ["limit=0", "limit=101", "limit=many", "cursor=nonsense"]) {
    const refusedQuery = await agentOf("A").rs(`${path}?${query}`);
    assert.equal(refusedQuery.status, 400, query);
    assert.equal(errorOf(refusedQuery), "invalid_request", query);
  }
});

test("a sync of another person and one that nobody has get the same 404, also when asked twice", async () => {
  for (const [theirs, unknown, path] of [
    ["run_refused", "run_nobody_has", (id: string) => `/v1/owner/runs/${id}`],
    [A().connectionId, "cin_nobody_has", (id: string) => `/v1/owner/connections/${id}/runs`],
  ] as const) {
    for (const round of ["first", "second"]) {
      const foreign = await agentOf("B").rs(path(theirs));
      const absent = await agentOf("B").rs(path(unknown));
      assert.equal(absent.status, 404, `${round}: ${absent.text}`);
      assert.deepEqual(shape(foreign, theirs), shape(absent, unknown), round);
    }
  }
  // The audit event of a refused question does not make the run B's: the page still refuses it.
  assert.equal((await pageOf("B").as("/_ref/runs/run_refused")).status, 404);
  assert.equal((await pageOf("B").as("/_ref/runs/run_nobody_has")).status, 404);
  assert.equal((await agentOf("A").rs("/v1/owner/runs/%25E0")).status, 404, "an id that is not valid encoding names nothing");
});

test("one run id on two connections is refused as ambiguous, never guessed", async () => {
  await runEvent("run_twice", "run.started", "started");
  await runEvent("run_twice", "run.started", "started", {}, A().upload.connectionId);
  const response = await agentOf("A").rs("/v1/owner/runs/run_twice");
  assert.equal(response.status, 409, response.text);
  assert.equal(errorOf(response), "run_ambiguous");
});

test("an app's token and a request without a token learn nothing, and the refusal is on record without the token", async () => {
  for (const path of ["/v1/owner/runs/run_refused", `/v1/owner/connections/${A().connectionId}/runs`]) {
    const app = await sendActorRequest(world.rsUrl, path, { Authorization: `Bearer ${A().app.accessToken}` });
    assert.equal(app.status, 403, path);
    assert.equal(errorOf(app), "permission_error");
    assert.equal((await sendActorRequest(world.rsUrl, path, {})).status, 401, path);
    assert.equal((await sendActorRequest(world.rsUrl, path, { Cookie: A().sessionCookie })).status, 401, "a page's cookie is no token");
  }
  const events = await sqlAll<{ data_json: unknown; event_type: string; run_id: string | null; status: string }>(
    "SELECT * FROM spine_events WHERE event_type IN ('owner_agent.run.inspect', 'owner_agent.run.list')");
  assert.ok(events.some((event) => event.event_type === "owner_agent.run.list" && event.status === "failed"));
  assert.ok(events.some((event) => event.event_type === "owner_agent.run.inspect" && event.status === "succeeded"));
  assert.ok(events.every((event) => event.run_id === null), "an audit event never claims a run");
  const connectionOf = (event: { data_json: unknown }) =>
    ((typeof event.data_json === "string" ? JSON.parse(event.data_json) : event.data_json) as { connection_id: string | null }).connection_id;
  const refused = events.filter((event) => event.status === "failed");
  assert.ok(refused.every((event) => connectionOf(event) === null), "a refused request is not filed under a connection");
  assert.ok(events.some((event) => event.status === "succeeded" && connectionOf(event) === A().connectionId));
  const text = JSON.stringify(events);
  for (const secret of [A().ownerToken, A().app.accessToken, "481516", SOURCE_TEXT]) assert.ok(!text.includes(secret));
});

test("a paused or revoked connection keeps its list; a person whose access was taken away reads nothing", async () => {
  const path = `/v1/owner/connections/${B().connectionId}/runs`;
  for (const status of ["paused", "revoked"]) {
    await sqlAll("UPDATE connector_instances SET status = ? WHERE connector_instance_id = ? RETURNING status", [status, B().connectionId]);
    const kept = await agentOf("B").rs(path);
    assert.equal(kept.status, 200, `${status}: ${kept.text}`);
    assert.deepEqual(list(kept).data.map((row) => row.run_id).sort(), [B().runs.finished, B().runs.running, "run_of_b"].sort());
  }
  await sqlAll("UPDATE people SET paused_at = ? WHERE subject_id = ? RETURNING subject_id", [Date.now(), B().subject]);
  try {
    assert.equal((await agentOf("B").rs(path)).status, 401);
    assert.equal((await agentOf("B").rs(`/v1/owner/runs/${B().runs.finished}`)).status, 401);
  } finally {
    await sqlAll("UPDATE people SET paused_at = NULL WHERE subject_id = ? RETURNING subject_id", [B().subject]);
  }
});

test("an agent stops a sync that a person started and one that the schedule started, as the page does", async () => {
  const server = world.server as unknown as {
    controller: { cancelRun: unknown; findActiveRunByRunId: unknown; getActiveRunOwnerSubjectId: unknown };
    schedulerManager: { cancelRun: unknown };
  };
  const { controller, schedulerManager } = server;
  const before = { cancelRun: controller.cancelRun, findActiveRunByRunId: controller.findActiveRunByRunId, getActiveRunOwnerSubjectId: controller.getActiveRunOwnerSubjectId };
  const schedulerCancel = schedulerManager.cancelRun;
  const stopped: string[] = [];
  const byHand = "run_by_hand";
  const scheduled = A().runs.running;
  controller.getActiveRunOwnerSubjectId = (id: string) => id === byHand ? A().subject : null;
  controller.cancelRun = (id: string, person: string) => { stopped.push(`controller ${id} ${person}`); return { run_id: id, status: "cancel_requested" }; };
  schedulerManager.cancelRun = (id: string, person: string) => {
    if (id !== scheduled) return { run_id: id, status: "no_active_run" };
    stopped.push(`scheduler ${id} ${person}`);
    return { run_id: id, status: "cancel_requested" };
  };
  try {
    for (const id of [byHand, scheduled]) {
      const foreign = await agentOf("B").rs(`/v1/owner/runs/${id}/cancel`, { method: "POST" });
      const absent = await agentOf("B").rs("/v1/owner/runs/run_nobody_has/cancel", { method: "POST" });
      assert.equal(absent.status, 404, absent.text);
      assert.equal(errorOf(absent), "no_active_run");
      assert.deepEqual(shape(foreign, id), shape(absent, "run_nobody_has"));
    }
    const app = await sendActorRequest(world.rsUrl, `/v1/owner/runs/${scheduled}/cancel`, { Authorization: `Bearer ${A().app.accessToken}` }, { method: "POST" });
    assert.equal(app.status, 403);
    assert.deepEqual(stopped, [], "nobody else's request stopped anything");

    assert.equal(run(await agentOf("A").rs(`/v1/owner/runs/${scheduled}`)).links.cancel, `/v1/owner/runs/${scheduled}/cancel`);
    for (const id of [byHand, scheduled]) {
      const answer = await agentOf("A").rs(`/v1/owner/runs/${id}/cancel`, { method: "POST" });
      assert.equal(answer.status, 202, answer.text);
      assert.deepEqual(answer.body, { object: "run_cancel_ack", run_id: id, status: "cancel_requested" });
    }
    assert.deepEqual(stopped, [`controller ${byHand} ${A().subject}`, `scheduler ${scheduled} ${A().subject}`]);
  } finally {
    Object.assign(controller, before);
    schedulerManager.cancelRun = schedulerCancel;
  }
});

test("a sync that has ended cannot be stopped, and the agent is offered no stop for it", async () => {
  const path = `/v1/owner/runs/${A().runs.finished}`;
  assert.equal(run(await agentOf("A").rs(path)).links.cancel, undefined);
  const answer = await agentOf("A").rs(`${path}/cancel`, { method: "POST" });
  assert.equal(answer.status, 409, answer.text);
  assert.equal(errorOf(answer), "run_already_terminal");
  assert.equal((await pageOf("A").as(`/_ref/runs/${A().runs.finished}/cancel`, { method: "POST" })).status, 409, "as the page says");
});
