// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock,test } from "node:test";
import type { SyncEntry, RunStatusEnvelope } from "../../lib/ref-client.ts";
let status: RunStatusEnvelope | null = null;
let interruptedRunId: string | undefined;
const row: SyncEntry = {id:"old-sync",history_id:"1",connection_id:"mail-account",connector_id:"gmail",at:"2026-11-24T23:30:00.000Z",started_at:"2026-11-24T23:28:00.000Z",completed_at:"2026-11-24T23:30:00.000Z",outcome:"finished",records:14,trigger:null,cause:null};
let persisted = row;
mock.module("../../lib/ref-client.ts",{exports:{getRunStatus:async()=>status,getRunTimeline:async()=>null,listSyncHistory:async()=>({mode:"syncs",data:[persisted],has_more:false,next_cursor:null}),getConnectionSetupStatus:async()=>null}});
mock.module("server-only",{namedExports:{}});
import * as navigation from "next/navigation";
mock.module("next/navigation",{namedExports:{...navigation,useRouter:()=>({refresh(){},replace(){}})}});
mock.module("../../history/server-day.ts",{exports:{readPersonLanguage: async () => "en-US", readPersonClock: async () => ({ offset: 120, timeZone: "Europe/Helsinki" })}});
mock.module("../../history/load-sources.ts",{exports:{loadHistorySources:async()=>[{id:"mail-account",connector:"gmail",name:"Gmail (work)",interruptedRunId}],sourceName:()=>"Gmail (work)"}});
test("an old sync remains readable without retained events and does not invent kinds or a trigger",async()=>{
  const {loadOneSync}=await import("./load-one-sync.ts");
  const {model,offset,zone}=await loadOneSync("old-sync",{});
  assert.equal(zone, "Europe/Helsinki");
  assert.equal(offset,120); assert.equal(model?.outcome,"finished"); assert.equal(model?.total,14);
  assert.equal(model?.kinds,null); assert.equal(model?.trigger,null); assert.equal(model?.connection,"mail-account");
});
test("the current handle's liveness overrides an older durable result",async()=>{
  status={object:"run_status",connector_id:"gmail",connector_instance_id:"mail-account",failure:null,links:{timeline:""},record_outcomes: { permanently_rejected: null, unaccounted_by_stream: {} },started_at:row.started_at,completed_at:null,status:"active",terminal_reason:null,trace_id:null};
  const {loadOneSync}=await import("./load-one-sync.ts");
  assert.equal((await loadOneSync("old-sync",{})).model?.outcome,"syncing");
});

test("the sync page reports an interrupted run when its started-only handle outlives its live claim", async () => {
  interruptedRunId = "old-sync";
  persisted = { ...row, outcome: "syncing", completed_at: null };
  const { loadOneSync } = await import("./load-one-sync.ts");
  assert.equal((await loadOneSync("old-sync", {})).model?.outcome, "interrupted");
});

test("a gap the run recorded still counts when the persisted missing list is present and empty, or the gap has no stream", async () => {
  interruptedRunId = undefined;
  persisted = { ...row, id: "gap-sync", outcome: "finished", missing: [] };
  const base = { object: "run_status", connector_id: "gmail", connector_instance_id: "mail-account", failure: null, links: { timeline: "" }, record_outcomes: { permanently_rejected: null, unaccounted_by_stream: {} }, started_at: row.started_at, completed_at: row.completed_at, status: "completed", terminal_reason: null, trace_id: null };
  const setAside = { kind: "detail_gap", reason: "quarantined", recovery_hint: { action: "not_retriable", retryable: false }, stream: "messages" };
  const { loadOneSync } = await import("./load-one-sync.ts");
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  const text = async (id: string) => {
    const { model } = await loadOneSync(id, {});
    assert.ok(model);
    return { model, text: renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") };
  };
  status = { ...base, known_gaps: [setAside] } as unknown as RunStatusEnvelope;
  const empty = await text("gap-sync");
  assert.match(empty.text, /Finished with gaps\./, "an empty persisted list does not hide the run's own gap");
  assert.match(empty.text, /set it aside/);
  status = { ...base, known_gaps: [{ ...setAside, stream: undefined }] } as unknown as RunStatusEnvelope;
  const noStream = await text("gap-sync");
  assert.match(noStream.text, /Finished with gaps\./, "a gap with no stream counts");
  assert.ok(noStream.model.missing.some((item) => item.name === "records"));
  status = { ...base, known_gaps: [] } as unknown as RunStatusEnvelope;
  assert.doesNotMatch((await text("gap-sync")).text, /with gaps|set it aside/);
});
