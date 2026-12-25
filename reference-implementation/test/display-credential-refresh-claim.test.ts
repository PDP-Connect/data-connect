// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CREDENTIAL_ENCRYPTION_KEY_ENV } from "../server/stores/credential-encryption.ts";
import { emitSpineEvent } from "../lib/spine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { createSqliteConnectorInstanceCredentialStore } from "../server/stores/connector-instance-credential-store.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { listConnectorSummaries, productRunHistoryToConnectorRunSummary, sourceWorkForFailure } from "../server/ref-control.ts";
import type { ProductRunHistoryRecord } from "../server/stores/scheduler-store.ts";

test("the list projection keeps only a claim that asks for the person; the person's group follows it", () => {
  const now = "2026-12-24T19:00:00.000Z";
  const error = { code: null, message: "Synthetic replacement requested.", retryable: false };
  const history: ProductRunHistoryRecord = {
    attempt: 1, checkpointSummary: null, startedAt: now, completedAt: now,
    connectorId: "fixture", connectorInstanceId: "fixture-connection",
    source: { id: "fixture", kind: "connector" }, runId: "fixture-run",
    status: "failed", recordsEmitted: 0, knownGaps: [],
    failureReason: "connector_reported_failed", connectorError: error,
  };
  const previous = productRunHistoryToConnectorRunSummary(history, null);
  assert.ok(previous);
  const projected = productRunHistoryToConnectorRunSummary({
    ...history, connectorError: { ...error, recovery_hint: { action: "refresh_credentials" } },
  }, null);
  assert.ok(projected);
  assert.deepEqual(projected.connector_error, { ...previous.connector_error, recovery_hint: "refresh_credentials" });
  for (const hint of ["not_retriable", "made_up"]) {
    const other = productRunHistoryToConnectorRunSummary({ ...history, connectorError: { ...error, recovery_hint: hint } }, null);
    assert.deepEqual(other?.connector_error, previous.connector_error);
  }
  // A stop that needs the person stands under "Needs you" whatever the schedule says; the same stop without the claim does not.
  for (const [schedule, streak, unknownGroup] of [
    [null, null, "needs_owner"],
    [{ enabled: true, effective_mode: "automatic" }, 1, "system_issue"],
    [{ enabled: true, effective_mode: "automatic" }, 3, "needs_owner"],
  ] as const) {
    const input = { schedule, streak, nowIso: now, fallback: "system_issue" as const };
    assert.equal(sourceWorkForFailure({ ...input, run: { ...previous, failure_reason: null } }), unknownGroup);
    assert.equal(sourceWorkForFailure({ ...input, run: previous }), "system_issue");
    assert.equal(sourceWorkForFailure({ ...input, run: projected }), "needs_owner");
    // A sync that is running now, or a state the server already gave to the person, is not overwritten.
    assert.equal(sourceWorkForFailure({ ...input, run: projected, fallback: "working" }), "working");
    assert.equal(sourceWorkForFailure({ ...input, run: { ...projected, status: "succeeded" }, fallback: "none" }), "none");
  }
});

const YNAB = "ynab";
const CONNECTION = "cin_ynab_wrong_key";
const consoleLib = new URL("../../apps/console/src/app/(console)/lib/", import.meta.url);

type Answer = { words: string; needsYou: boolean; action: { label?: string } | null };
type Work = { needsOwner: { what: string; actionLabel: string | null }[]; systemIssues: unknown[] };

/** The two pages' own readers, over the row the server's list returns. */
async function pagesSay(): Promise<{ row: Answer; work: Work; group: string | undefined }> {
  const source = (await listConnectorSummaries(null, { scope: personScopeFromCheckedSubject("owner_local", "owner_session") })).find((entry) => entry.connection_id === CONNECTION);
  const { sourceAnswer } = await import(new URL("source-status-words.ts", consoleLib).href) as { sourceAnswer: (source: unknown, options: object) => Answer };
  const { sourceWorkFromConnectors } = await import(new URL("source-actionability.ts", consoleLib).href) as { sourceWorkFromConnectors: (sources: unknown[]) => Work };
  return { row: sourceAnswer(source, { now: new Date("2026-12-24T19:05:00.000Z") }), work: sourceWorkFromConnectors([source]), group: source?.source_work };
}

async function finishRun(runId: string, at: string, data: Record<string, unknown> | null) {
  const base = { actor_id: YNAB, actor_type: "runtime", object_id: runId, object_type: "run", run_id: runId, source_id: YNAB, source_kind: "connector", occurred_at: at };
  const ids = { connection_id: CONNECTION, connector_instance_id: CONNECTION, source: { id: YNAB, kind: "connector" } };
  await emitSpineEvent({ ...base, data: { ...ids, boot_epoch: "11111111-1111-4111-8111-111111111111", seq: 1 }, event_type: "run.started", status: "started" });
  await emitSpineEvent({ ...base, data: { ...ids, ...(data ?? { records_emitted: 1 }) }, event_type: data ? "run.failed" : "run.completed", status: data ? "failed" : "succeeded" });
}

test("a YNAB source with a wrong key stands under Needs you on both pages, and leaves after a good sync", async (t) => {
  initDb(":memory:");
  t.after(() => closeDb());
  await createPeopleStore().adoptInstallOwner("owner_local");
  const manifest = readFileSync(new URL("fixtures/shipped-manifests/connectors/ynab/manifest.json", import.meta.url), "utf8");
  const created = "2026-12-20T00:00:00.000Z";
  getDb().prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(YNAB, manifest, created);
  await createSqliteConnectorInstanceStore().upsert({
    connectorId: YNAB, connectorInstanceId: CONNECTION, createdAt: created, updatedAt: created, displayName: "YNAB", ownerSubjectId: "owner_local",
    sourceBinding: { kind: "static_secret" }, sourceBindingKey: "ynab", sourceKind: "account", status: "active",
  });
  // The key stays saved after a refusal, so no page may word this as a missing key.
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "synthetic-key-for-this-test-only";
  t.after(() => { delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV]; });
  await createSqliteConnectorInstanceCredentialStore().capture({
    connectorInstanceId: CONNECTION, credentialKind: "personal_access_token", now: created, ownerSubjectId: "owner_local", secret: "synthetic-ynab-token",
  });
  await finishRun("run_good", "2026-12-24T18:00:00.000Z", null);

  // From connector 0.3.43 the refusal is a sentence plus the hint; before it, the bare code and no hint.
  for (const [index, error] of [
    { connector_error_message: "YNAB did not accept the access token, so add a new one.", connector_error_recovery_hint: "refresh_credentials" },
    { connector_error_message: "ynab_auth_failed" },
  ].entries()) {
    await finishRun(`run_refused_${index}`, `2026-12-24T18:1${index}:00.000Z`, { ...error, connector_error_retryable: false, reason: "connector_reported_failed" });
    const refused = await pagesSay();
    assert.equal(refused.row.words, "YNAB didn’t accept the key.");
    assert.equal(refused.row.needsYou, true);
    assert.equal(refused.group, "needs_owner");
    assert.deepEqual(refused.work.needsOwner.map(({ what, actionLabel }) => [what, actionLabel]), [["YNAB didn’t accept the key.", "Enter the key again"]]);
    assert.equal(refused.work.systemIssues.length, 0);
  }

  // The key works and the source asks for a step there: no page asks for the key again.
  await finishRun("run_step", "2026-12-24T18:20:00.000Z", {
    connector_error_message: "ynab_auth_failed: 403", connector_error_recovery_hint: "manual_action_required",
    connector_error_retryable: false, reason: "connector_reported_failed",
  });
  const step = await pagesSay();
  assert.equal(step.row.words, "YNAB is waiting for you to finish a step.");
  assert.equal(step.group, "needs_owner");
  assert.deepEqual(step.work.needsOwner.map(({ what }) => what), ["YNAB is waiting for you to finish a step."]);

  await finishRun("run_good_again", "2026-12-24T18:30:00.000Z", null);
  const recovered = await pagesSay();
  assert.doesNotMatch(recovered.row.words, /key/);
  assert.equal(recovered.work.needsOwner.length, 0);
});
