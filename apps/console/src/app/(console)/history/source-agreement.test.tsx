// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {mock,test} from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {JSDOM} from "jsdom";
import {AGREEMENT_STATES,agreementPractice} from "../sources/[connector]/agreement-practice.ts";
import {sourceStatusWords,sourceStateSentence} from "../lib/source-status-words.ts";
import {toSourceInstanceView} from "../sources/sources-view-model.ts";
import {buildHomeViewModel} from "../components/views/standing-view-model.ts";
import {SourceRowStatus} from "../sources/source-row-status.tsx";
import {SourceStatusText} from "../components/source-status-text.tsx";
import {SourceStateSentenceText} from "../sources/[connector]/source-state-sentence.tsx";
import {applyCurrentSourceWords} from "./current-source-words.ts";
import {withCurrentSourceState} from "../syncs/current-source-state.ts";
import {historyActionLabel,SyncHistoryDays,syncDayProblem} from "../syncs/daily-syncs-view.tsx";
import {oneSyncPractice} from "../syncs/[runId]/one-sync-model.ts";
import {syncPractice} from "./practice.ts";
import {sourceName} from "./source-names.ts";
import type {HistorySource} from "./source-names.ts";
mock.module(new URL("../syncs/[runId]/actions.ts",import.meta.url).href,{exports:{cancelRunAction:async()=>({ok:true}),submitRunInteractionAction:async()=>({error:null,status:"success"})}});
mock.module("server-only",{namedExports:{}});
mock.module("next/navigation",{exports:{useRouter:()=>({refresh(){/* inert router */},replace(){/* inert router */}})}});
Object.assign(globalThis,{React});
const now=new Date("2026-11-26T12:00:00Z");
const homeInputs={approvals:[],approvalsFailed:false,approvalsHaveMore:false,apps:{status:"not-read" as const},summary:null,summaryFailed:false,now,reloadHref:"/",hrefs:{addSource:"/data-sources/add",connect:"/connect-an-app",deployment:"/server-checks",deploymentTokens:"/server-checks/access-for-scripts-and-tools",grant:(id:string)=>`/apps/${id}`,approval:(id:string)=>`/apps/approvals/${id}`,grants:"/apps",source:(id:string)=>`/data-sources/${id}`,sources:"/data-sources"}};
function text(node:React.ReactElement){const dom=new JSDOM(renderToStaticMarkup(node));const result=dom.window.document.body.textContent??"";dom.window.close();return result;}
function labels(node:React.ReactElement){const dom=new JSDOM(renderToStaticMarkup(node));const actions=[...dom.window.document.querySelectorAll("a,button")].map(a=>a.textContent).filter(label=>["Try again","Sync again","Sync again to copy the rest.","Sign in again","Repair","Set up again","Resume","Resume schedule","View this device","What to do","Sync now","Continue setup","Review setup","Review result"].includes(label??""));dom.window.close();return actions;}
for(const state of AGREEMENT_STATES) { test(`five places agree: ${state}`,async(t)=>{
 t.mock.timers.enable({apis:["Date"],now});
 const model=agreementPractice(state);assert.ok(model);const {source}=model;const status=sourceStatusWords(source,{now});
 const list=toSourceInstanceView(source);const home=buildHomeViewModel({ ...{...homeInputs,sourcePage:{kind:"ok",hasMore:false,sources:[source]}}, language: "en-US" });
 const homeItems=home.needs.flatMap(need=>need.kind==="group"?need.items:[need]);
 const homeRow=[...homeItems,...home.dataSources].find(candidate=>candidate.id===source.connection_id);
 const historySource:HistorySource={id:source.connection_id,connector:source.connector_id,name:source.display_name,serviceName:source.connector_display_name??undefined};
 applyCurrentSourceWords([source],[historySource]);
 const fixture=syncPractice("mixed",0);assert.equal(fixture.history.mode,"days");if(fixture.history.mode!=="days") { return; }
 const [stored]=fixture.history.data;assert.ok(stored);
 const row={...stored,connection_id:source.connection_id,connector_id:source.connector_id,last_outcome:source.last_run?.status==="failed"?"failed" as const:"finished" as const,evidence:{reason:source.last_run?.failure_reason ?? null,error:null,connector_error:null}};
 const current=withCurrentSourceState([row],[historySource]);
 const [currentRow]=current;assert.ok(currentRow);
 const history=<SyncHistoryDays language="en-US" rows={current} sources={[historySource]} offset={0} expand />;
 const {OneSyncView}=await import("../syncs/[runId]/one-sync-view.tsx");
 const one=Object.assign(oneSyncPractice("failed"),{connection:source.connection_id,name:source.display_name,currentSource:historySource});
 const sync=<OneSyncView language="en-US" model={one} offset={0} practice />;
 const page=text(<SourceStateSentenceText connectionId={source.connection_id} status={status} sentence={sourceStateSentence(source,{now,name:"Northwind"})} />);
 assert.equal(text(<SourceRowStatus instance={list} />).replace(/\s+/g," "),status.words.replace(" · ",""));
 if(homeRow?.status) { assert.equal(text(<SourceStatusText status={homeRow.status} />),status.words); }
 assert.ok(page.length>0);
 // History names one past sync, so its row says "This sync" where the source says "The last sync".
 const presentWords=status.words.replace(/\.$/,"");
 assert.ok([presentWords,presentWords.replace("The last sync","This sync")].some(words=>text(history).includes(words)),"history must print the present short words (a failed day that already says the same cause prints it once)");
 // The run's own sentence says "It could not finish. DataConnect couldn’t tell why." once; the source's longer line for the same
 // unknown cause is not printed beside it (the page's one next step follows). Every other state prints the present short words.
 const syncText=text(sync);
 const saysUnknownOnce=/It could not finish\. DataConnect couldn’t tell why\./.test(syncText) && /couldn’t tell why/.test(status.words);
 assert.ok(syncText.includes(status.words) || saysUnknownOnce,"sync page must print the present short words");
 if(state.startsWith("device")) {
  assert.ok(status.words.startsWith("The computer that holds this data (Practice computer) could not send 4,959 records"),status.words);
  assert.equal(status.action?.label,"What to do");
  assert.ok(sourceStateSentence(source,{now,name:"Northwind"}).text.startsWith("The computer that holds this data"));
 }
 const expected=status.action?[status.action.label]:[];
 const historyLabels=[...new JSDOM(renderToStaticMarkup(history)).window.document.querySelectorAll("a")].map(link=>link.textContent ?? "").filter(label=>/^Open .+ to /.test(label));
 // The history button opens the data source's page, so it names the step and says it opens the page.
 assert.deepEqual(historyLabels,currentRow.last_outcome==="failed"?expected.map(label=>historyActionLabel(label,historySource.serviceName ?? sourceName([historySource],source.connection_id,source.connector_id))):[],"history action must be the current source action, drawn only under a sync that failed");
 assert.deepEqual(labels(sync),expected,"sync page action must be the current source action");
 assert.equal(home.needs.filter(need=>need.kind!=="approval").length,status.needsYou?1:0,"Needs you equals sources whose action is required, including lifecycle recovery");
 assert.equal(syncDayProblem(currentRow),Boolean((historySource as HistorySource & {currentProblem:boolean}).currentProblem),"Only problems uses the current answer");
}); }
