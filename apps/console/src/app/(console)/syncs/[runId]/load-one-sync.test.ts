// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock,test } from "node:test";
import type { SyncEntry, RunStatusEnvelope } from "../../lib/ref-client.ts";
let status: RunStatusEnvelope | null = null;
let interruptedRunId: string | undefined;
const row: SyncEntry = {id:"old-sync",history_id:"1",connection_id:"mail-account",connector_id:"gmail",at:"2026-11-24T23:30:00.000Z",started_at:"2026-11-24T23:28:00.000Z",completed_at:"2026-11-24T23:30:00.000Z",outcome:"finished",records:14,trigger:null,cause:null};
let persisted = row;
mock.module("../../lib/ref-client.ts",{exports:{getRunStatus:async()=>status,getRunTimeline:async(_id:string,options?:{newest?:boolean})=>{assert.equal(options?.newest,true,"an open question is at the end of a long timeline");return null;},listSyncHistory:async()=>({mode:"syncs",data:[persisted],has_more:false,next_cursor:null}),getConnectionSetupStatus:async()=>null}});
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
  assert.equal(model?.permanentlyRejected, null);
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
  assert.match(empty.text, /finished\. Some records weren’t copied\./, "an empty persisted list does not hide the run's own gap");
  assert.match(empty.text, /set it aside/);
  status = { ...base, known_gaps: [{ ...setAside, stream: undefined }] } as unknown as RunStatusEnvelope;
  const noStream = await text("gap-sync");
  assert.match(noStream.text, /finished\. Some records weren’t copied\./, "a gap with no stream counts");
  assert.match(noStream.text, /Not copied this time/);
  status = { ...base, known_gaps: [] } as unknown as RunStatusEnvelope;
  assert.doesNotMatch((await text("gap-sync")).text, /Some records weren|set it aside/);
});

async function renderRejectionHistory(permanentlyRejected: number | null, copied = 14, outcome: "finished" | "failed" = "finished") {
  interruptedRunId = undefined;
  persisted = { ...row, id: "records-sync", outcome, records: copied, missing: [] };
  status = {
    object: "run_status",
    connector_id: persisted.connector_id,
    connector_instance_id: persisted.connection_id,
    failure: null,
    links: { timeline: "" },
    record_outcomes: { permanently_rejected: permanentlyRejected, unaccounted_by_stream: {} },
    started_at: persisted.started_at,
    completed_at: persisted.completed_at,
    status: "completed",
    terminal_reason: null,
    trace_id: null,
  };
  const { loadOneSync } = await import("./load-one-sync.ts");
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  const { model, offset, language, zone, now } = await loadOneSync("records-sync", {});
  assert.ok(model);
  const markup = renderToStaticMarkup(React.createElement(OneSyncView, { model, offset, language, zone, now }));
  const text = markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(markup, /href="\/sync-history\/records-sync\/technical"[^>]*>Technical details<\/a>/);
  return { model, text };
}

test("history shows the server's rejection count instead of Finished, with its Technical details link", async () => {
  const { model, text } = await renderRejectionHistory(3);
  assert.equal(model.permanentlyRejected, 3);
  assert.equal(text.match(/DataConnect couldn’t save 3 records\./g)?.length, 1);
  assert.match(text, /This sync finished\. DataConnect couldn’t save 3 records\./);
  assert.doesNotMatch(text, /\bTry again\b|\bSync again\b/i);
  assert.match(text, /Copied 14 records\./);
  const allRejected = await renderRejectionHistory(4, 0);
  assert.match(allRejected.text, /DataConnect couldn’t save 4 records\./);
  assert.doesNotMatch(allRejected.text, /Nothing to copy/);
});

test("a failed sync says how many records the server rejected once, beside its own cause", async () => {
  const { model, text } = await renderRejectionHistory(3, 14, "failed");
  assert.equal(model.outcome, "failed");
  assert.equal(text.match(/DataConnect couldn’t save 3 records\./g)?.length, 1);
  assert.match(text, /could not finish/, "the failed sentence is still the page's one sentence");
  const none = await renderRejectionHistory(0, 14, "failed");
  assert.doesNotMatch(none.text, /DataConnect couldn’t save/);
});

test("history keeps the finished sentence for a known zero rejected records", async () => {
  const { model, text } = await renderRejectionHistory(0);
  assert.equal(model.permanentlyRejected, 0);
  assert.match(text, /finished\./);
  assert.doesNotMatch(text, /DataConnect couldn’t save/);
});

test("history does not claim a count when the server does not know how many it rejected", async () => {
  const { model, text } = await renderRejectionHistory(null);
  assert.equal(model.permanentlyRejected, null);
  assert.match(text, /finished\./);
  assert.doesNotMatch(text, /DataConnect couldn’t save|0 records\b/);
});

test("finished sync fixtures place a kind exactly once and say only what its schedule can do", async () => {
  const { oneSyncSections, oneSyncPractice } = await import("./one-sync-model.ts");
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  const pending = { kind: "detail_gap", reason: "rate_limited", stream: "messages", recovery_hint: { retryable: true } };
  const setAside = { ...pending, reason: "quarantined", recovery_hint: { action: "not_retriable", retryable: false } };
  const base = { ...oneSyncPractice("finished"), kindNames: { messages: "Messages" } };
  const html = (model: typeof base) => renderToStaticMarkup(React.createElement(OneSyncView, { model, language: "en-US", offset: 0, practice: true }));
  const thirteen = { ...base, kinds: [{ kind: "messages", count: 13 }], knownGaps: [pending], missing: [{ name: "Messages", stream: "messages", canRetry: true }] };
  const armed = html({ ...thirteen, retryArmed: true });
  assert.match(armed, /copied 13 records/);
  assert.match(armed, /More is still being copied\./);
  assert.doesNotMatch(armed, /Still to come|Not copied this time|with gaps/);
  assert.match(html({ ...thirteen, retryArmed: false }), /There is more to copy\. Sync again to get it\./);
  const none = { ...thirteen, kinds: [], total: 0 };
  assert.match(html({ ...none, retryArmed: true }), /DataConnect will keep trying on its own\./);
  assert.match(html({ ...none, retryArmed: false }), /Sync again to get it\./);
  const terminal = { ...thirteen, knownGaps: [setAside], kinds: [{ kind: "messages", count: 1 }] };
  const ended = html(terminal);
  assert.match(ended, /copied 1 record(?:<|\s)/);
  assert.match(ended, /finished\. Some records weren’t copied\./);
  assert.match(ended, /set it aside/);
  const { SYNC_DETAIL_STATES } = await import("../../history/practice.ts");
  const fixtures = SYNC_DETAIL_STATES.map(state => oneSyncPractice(state));
  for (const model of [...fixtures, thirteen, none, terminal]) {
    const sections = oneSyncSections(model);
    const kinds = [sections.needsYou, sections.brought, sections.stillToCome, sections.notCopied].flat().map(item => item.kind);
    assert.equal(kinds.length, new Set(kinds).size);
  }
});

test("each finished-run place and both finished headlines read in the ruled words", async () => {
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  const base = { ...oneSyncPractice("finished"), kindNames: { messages: "Messages", attachments: "Attachments" } };
  const text = (model: typeof base) => renderToStaticMarkup(React.createElement(OneSyncView, { model, language: "en-US", offset: 0, practice: true })).replace(/&#x27;/g, "'");
  const clean = text(base);
  assert.match(clean, /It finished\. It took /);
  assert.match(clean, /What it copied/);
  assert.doesNotMatch(clean, /weren’t copied|Still to come|Not copied this time|Needs you/);
  const needsYou = text({ ...base, missing: [{ name: "Messages", stream: "messages", canRetry: false }],
    currentSource: { id: "practice-source-4", connector: "northwind", name: "Northwind", lastRunId: base.id, latestGapClasses: [{ stream: "messages", kind: "needs_person" }] } });
  assert.match(needsYou, /Needs you/);
  assert.doesNotMatch(needsYou, /finished\./, "a kind that needs the person keeps the needs-you headline");
  const partial = text({ ...base, kinds: [{ kind: "messages", count: 13 }], knownGaps: [{ kind: "detail_gap", reason: "upstream_error", stream: "messages", recovery_hint: { action: "not_retriable", retryable: false } }] });
  assert.match(partial, /What it copied/);
  assert.match(partial, /Some could not be copied\./);
  assert.match(partial, /finished\. Some records weren’t copied\./);
  const pendingNone = text({ ...base, kinds: [], total: 0, retryArmed: true, knownGaps: [{ kind: "detail_gap", reason: "rate_limited", stream: "messages", recovery_hint: { retryable: true } }] });
  assert.match(pendingNone, /Still to come/);
  assert.match(pendingNone, /It finished\. It took /, "a kind still to come does not make the run incomplete");
  assert.doesNotMatch(pendingNone, /Nothing to copy/, "a run with a kind still to come does not say there was nothing to copy");
  const notCopied = text({ ...base, kinds: [], total: 0, knownGaps: [{ kind: "stream_gap", reason: "upstream_error", stream: "attachments", recovery_hint: { retryable: true } }] });
  assert.match(notCopied, /Not copied this time/);
  assert.match(notCopied, />Try again</);
  assert.doesNotMatch(notCopied, /Nothing to copy/, "a run with a kind not copied does not say there was nothing to copy");
  const skipped = [{ kind: "skip_result", reason: "rate_limited", stream: "attachments", recovery_hint: { action: "unknown", retryable: false } }];
  const noneCopied = text({ ...base, kinds: [], total: 0, knownGaps: skipped });
  const someCopied = text({ ...base, kinds: [{ kind: "attachments", count: 3 }], total: 3, knownGaps: skipped });
  assert.match(someCopied, /copied 3 records/);
  for (const page of [noneCopied, someCopied]) {
    assert.match(page, /Northwind asked DataConnect to slow down\. A later sync can try to copy these records again\./);
    assert.doesNotMatch(page, />Try again</, "a skip without a retry hint does not offer a retry button");
  }
  for (const page of [clean, needsYou, partial, pendingNone, notCopied]) assert.doesNotMatch(page, /with gaps|Didn.t come|the next sync/i);
});
