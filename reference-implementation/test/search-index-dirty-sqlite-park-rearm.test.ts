// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// SQLite twin of the Postgres park/backoff/rearm assertions in
// search-index-reconcile-scope-isolation.postgres.test.ts (record-failure.sql
// and rearm.sql are a separate implementation of the same schedule).

import assert from "node:assert/strict";
import test from "node:test";
import { exec, getOne } from "../lib/db.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  markSearchIndexDirtySqlite,
  parkSearchIndexDirtyScope,
  rearmSearchIndexDirtyScope,
  recordSearchIndexDirtyFailure,
} from "../server/stores/search-index-dirty-store.ts";
import { systemScope } from "../server/person-scope.ts";

const ROUND_SCOPE = systemScope("test search index round");

test("SQLite: a failure from a stale revision neither increments attempts nor delays a newer dirty generation", async () => {
  initDb(":memory:");
  try {
    const key = { connectorInstanceId: "cin_sqlite_stale", stream: "alpha" };
    markSearchIndexDirtySqlite({ ...key, connectorId: "c" }, new Date().toISOString()); // revision 1
    markSearchIndexDirtySqlite({ ...key, connectorId: "c" }, new Date().toISOString()); // revision 2: newer generation
    const applied = await recordSearchIndexDirtyFailure(key, 1, "stale attempt failed");
    assert.equal(applied, false);
    const row = getOne<{ attempts: number; dirty: number; next_attempt_at: string | null; revision: number }>(
      {
        sql: "SELECT attempts, dirty, next_attempt_at, revision FROM search_index_dirty WHERE connector_instance_id = ? AND stream = ?",
      } as never,
      [key.connectorInstanceId, key.stream]
    );
    assert.deepEqual({ ...row }, { attempts: 0, dirty: 1, next_attempt_at: null, revision: 2 });
    assert.equal(await recordSearchIndexDirtyFailure(key, 2, "current attempt failed"), true);
  } finally {
    closeDb();
  }
});

test("SQLite: an explicit park rejects an in-flight failure, backoff grows past 600s, and rearm fences stale work", async () => {
  initDb(":memory:");
  try {
    const key = { connectorInstanceId: "cin_sqlite_park", stream: "alpha" };
    markSearchIndexDirtySqlite({ ...key, connectorId: "c" }, new Date().toISOString());
    const read = () =>
      getOne<{ attempts: number; dirty: number; next_attempt_at: string | null; revision: number }>(
        {
          sql: "SELECT attempts, dirty, next_attempt_at, revision FROM search_index_dirty WHERE connector_instance_id = ? AND stream = ?",
        } as never,
        [key.connectorInstanceId, key.stream]
      );
    exec(
      {
        sql: "UPDATE search_index_dirty SET attempts = 60, next_attempt_at = NULL WHERE connector_instance_id = ?",
      } as never,
      [key.connectorInstanceId]
    );
    const before = Date.now();
    await recordSearchIndexDirtyFailure(key, 1, "persistent");
    const delay = (Date.parse(read()?.next_attempt_at as string) - before) / 1000;
    assert.ok(delay > 3600, `backoff ${delay}s`);

    const parkedRevision = read()?.revision as number;
    const delayBeforePark = read()?.next_attempt_at;
    assert.equal(await parkSearchIndexDirtyScope(key), true);
    assert.equal(await recordSearchIndexDirtyFailure(key, parkedRevision, "in-flight"), false);
    assert.equal(
      read()?.next_attempt_at,
      delayBeforePark,
      "an in-flight failure must not replace a park's existing delay"
    );

    const revisionBefore = read()?.revision as number;
    await rearmSearchIndexDirtyScope(key);
    assert.deepEqual({ ...read() }, { attempts: 0, dirty: 1, next_attempt_at: null, revision: revisionBefore + 1 });
  } finally {
    closeDb();
  }
});

test("SQLite: model readiness rearms only deferred meanings, once, without undoing checked words", async t => {
  const { configureSemanticBackend, makeStubBackend, observeSemanticModelReadiness, startSemanticEmbeddingWarmup } = await import("../server/search-semantic.ts");
  const { listDirtySearchIndexScopes } = await import("../server/stores/search-index-dirty-store.ts");
  initDb(":memory:");
  t.mock.timers.enable({apis:["Date"], now:Date.parse("2026-12-20T00:00:00Z")});
  const missing = "semantic_fields is declared for this stream but the configured model cannot load; semantic sync is unproven, dirty flag retained";
  const model = {connectorInstanceId:"cin_model_only",stream:"items"};
  const parked = {connectorInstanceId:"cin_parked_model",stream:"items"};
  const other = {connectorInstanceId:"cin_other_failure",stream:"items"};
  const read = (k:typeof model) => getOne<{attempts:number;next_attempt_at:string|null;revision:number;words_checked_revision:number|null;operator_parked:number}>({sql:"SELECT attempts,next_attempt_at,revision,words_checked_revision,operator_parked FROM search_index_dirty WHERE connector_instance_id=? AND stream=?"} as never,[k.connectorInstanceId,k.stream])!;
  let ready=false;
  const backend = {...makeStubBackend({dimensions:8}),available:()=>ready,supportsDeviceAttemptDeadline:()=>true,deviceIngestMayDeferSemantic:()=>!ready,prepare:async()=>{ready=true;}};
  try {
    configureSemanticBackend(backend);
    for(const k of [model,parked,other]){
      markSearchIndexDirtySqlite({...k,connectorId:"fixture"},new Date().toISOString());
      exec({sql:"UPDATE search_index_dirty SET words_checked_revision=revision, attempts=60 WHERE connector_instance_id=? AND stream=?"} as never,[k.connectorInstanceId,k.stream]);
      await recordSearchIndexDirtyFailure(k,1,k===other?"some other failure":missing);
    }
    await parkSearchIndexDirtyScope(parked);
    const parkBefore=read(parked),otherBefore=read(other);
    assert.equal((await listDirtySearchIndexScopes(10)).length,0);
    await observeSemanticModelReadiness(ROUND_SCOPE);
    assert.equal((await listDirtySearchIndexScopes(10)).length,0,"a model that is not ready releases nothing");
    await startSemanticEmbeddingWarmup();
    await observeSemanticModelReadiness(ROUND_SCOPE);
    assert.deepEqual((await listDirtySearchIndexScopes(10)).map(k=>k.connectorInstanceId),[model.connectorInstanceId]);
    const after=read(model);
    assert.equal(after.words_checked_revision,after.revision,"verified words survive automatic rearm");
    assert.equal(after.next_attempt_at,null);
    assert.deepEqual(read(parked),parkBefore);
    assert.deepEqual(read(other),otherBefore);
    await recordSearchIndexDirtyFailure(model,after.revision,missing);
    const failedAgain=read(model);
    await observeSemanticModelReadiness(ROUND_SCOPE);
    assert.deepEqual(read(model),failedAgain,"still-ready model does not release another pause");
    ready=false;
    await observeSemanticModelReadiness(ROUND_SCOPE);
    await startSemanticEmbeddingWarmup();
    await observeSemanticModelReadiness(ROUND_SCOPE);
    assert.equal(read(model).next_attempt_at,null,"a genuine later readiness edge rearms again");
  } finally {
    configureSemanticBackend(null);
    t.mock.timers.reset();
    closeDb();
  }
});

test("SQLite: a ready restart releases previously recorded pauses, and a disabled backend releases none", async () => {
  const { configureSemanticBackend, makeStubBackend, observeSemanticModelReadiness } = await import("../server/search-semantic.ts");
  const { SEMANTIC_BACKEND_ABSENT_ERROR, SEMANTIC_MODEL_UNAVAILABLE_ERROR, listDirtySearchIndexScopes } = await import("../server/stores/search-index-dirty-store.ts");
  initDb(":memory:");
  try {
    const key={connectorInstanceId:"cin_previous_model_pause",stream:"items"};
    markSearchIndexDirtySqlite({...key,connectorId:"fixture"},new Date().toISOString());
    await recordSearchIndexDirtyFailure(key,1,SEMANTIC_MODEL_UNAVAILABLE_ERROR);
    const whileOff={connectorInstanceId:"cin_search_by_meaning_off",stream:"items"};
    markSearchIndexDirtySqlite({...whileOff,connectorId:"fixture"},new Date().toISOString());
    await recordSearchIndexDirtyFailure(whileOff,1,SEMANTIC_BACKEND_ABSENT_ERROR);
    configureSemanticBackend(null);
    await observeSemanticModelReadiness(ROUND_SCOPE);
    assert.equal((await listDirtySearchIndexScopes(10)).length,0);
    configureSemanticBackend(makeStubBackend({dimensions:8}));
    await observeSemanticModelReadiness(ROUND_SCOPE);
    assert.deepEqual((await listDirtySearchIndexScopes(10)).map(k=>k.connectorInstanceId).sort(),[key.connectorInstanceId,whileOff.connectorInstanceId]);
  } finally { configureSemanticBackend(null); closeDb(); }
});
