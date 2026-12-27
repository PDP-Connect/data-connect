// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import {act} from "react";
import {createRoot} from "react-dom/client";
import {JSDOM} from "jsdom";
import {AppendHistory,historyStartLabel} from "./append-history.tsx";
import {PersonDateProvider} from "./person-date-context.tsx";
import {HistoryFilters,filterHref} from "./history-filters.tsx";
(globalThis as typeof globalThis & {React:typeof React;IS_REACT_ACT_ENVIRONMENT:boolean}).React=React;
(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
test("append keeps earlier rows, adds the next page once, and states where history ends",async()=>{
  const dom=new JSDOM('<div id="root"></div>',{url:"https://console.example/sync-history"});
  const previous={document:globalThis.document,window:globalThis.window,HTMLElement:globalThis.HTMLElement,Element:globalThis.Element};
  Object.assign(globalThis,{document:dom.window.document,window:dom.window,HTMLElement:dom.window.HTMLElement,Element:dom.window.Element});
  const root=createRoot(document.getElementById("root") as HTMLElement);let calls=0;
  try{
    await act(async () => root.render(
      <PersonDateProvider settings={{ language: "en-GB", zone: 0 }}><AppendHistory
        initial={{ items: [{key:"head",order:"2",content:<p>First 50 rows</p>}], next: "page2" }}
        label="Show more"
        load={(cursor) => {
          assert.equal(cursor, "page2");
          calls += 1;
          if (calls === 1) {
            return Promise.reject(new Error("read failed"));
          }
          return Promise.resolve({ items: [{key:"older",order:"1",content:<p>Next 40 rows</p>}], next: null, firstDay: "2026-08-13" });
        }}
      /></PersonDateProvider>
    ));
    await act(async () => {
      document.querySelector("button")?.click();
      await Promise.resolve();
    });
    assert.ok(document.body.textContent?.includes("Couldn’t load more history."));
    assert.equal(document.querySelector("button")?.textContent, "Try again");
    await act(async () => {
      document.querySelector("button")?.click();
      await Promise.resolve();
    });
    assert.match(document.body.textContent ?? "",/First 50 rowsNext 40 rowsHistory starts Thursday,?\s13\u00a0August(?:\u00a02026)?\./);
    assert.equal(calls,2);assert.equal(document.querySelector("button"),null);
    await act(async()=>root.render(<PersonDateProvider settings={{language:"en-GB",zone:0}}><AppendHistory initial={{items:[{key:"head",order:"2",content:<p>Updated first 50 rows</p>}],next:"page2"}} label="Show more" load={async()=>({items:[],next:null})} /></PersonDateProvider>));
    assert.match(document.body.textContent ?? "",/Updated first 50 rowsNext 40 rows/);
    await act(async()=>root.render(<PersonDateProvider settings={{language:"en-GB",zone:0}}><AppendHistory key="other-source" initial={{items:[{key:"filtered",order:"2",content:<p>Filtered first page</p>}],next:null}} label="Show more" /></PersonDateProvider>));
    assert.match(document.body.textContent ?? "",/Filtered first page/);assert.doesNotMatch(document.body.textContent ?? "",/Next 40/);
  }finally{await act(async()=>root.unmount());Object.assign(globalThis,previous);dom.window.close()}
});
test("filters apply once on change and preserve native GET without scripts",async()=>{
  const dom=new JSDOM('<div id="root"></div>',{url:"https://console.example/sync-history"});
  const previous={document:globalThis.document,window:globalThis.window};
  Object.assign(globalThis,{document:dom.window.document,window:dom.window});const root=createRoot(document.getElementById("root") as HTMLElement);
  try{
    await act(async()=>root.render(<HistoryFilters path="/sync-history"><select name="connection_id" aria-label="Source"><option value="">All</option><option value="mail">Mail</option></select></HistoryFilters>));
    let submitted=0;const form=document.querySelector("form") as HTMLFormElement;form.requestSubmit=()=>{submitted++};
    const select=document.querySelector("select") as HTMLSelectElement;select.value="mail";
    await act(async()=>{select.dispatchEvent(new dom.window.Event("change",{bubbles:true}))});
    assert.equal(submitted,1);assert.equal(form.getAttribute("action"),"/sync-history");
    assert.equal(filterHref("/sync-history",new dom.window.FormData(form).entries()),"/sync-history?connection_id=mail");
    assert.equal(historyStartLabel("2026-08-13","en-GB",Date.UTC(2027,0,1)),"History starts Thursday, 13\u00a0August\u00a02026.");
  }finally{await act(async()=>root.unmount());Object.assign(globalThis,previous);dom.window.close()}
});

test("read pagination merges consecutive lines across the page boundary",async()=>{
  const {ReadDayPager}=await import("../activity/day/read-day-pager.tsx");
  const {readPractice}=await import("./practice.ts");const fixture=readPractice("seven-fifty");if(fixture.mode!=="reads") { throw new Error("fixture"); }
  const dom=new JSDOM('<div id="root"></div>',{url:"https://console.example/activity/day"});
  const previous={document:globalThis.document,window:globalThis.window,HTMLElement:globalThis.HTMLElement,Element:globalThis.Element};
  Object.assign(globalThis,{document:dom.window.document,window:dom.window,HTMLElement:dom.window.HTMLElement,Element:dom.window.Element});const root=createRoot(document.getElementById("root") as HTMLElement);
  try {
    await act(async()=>root.render(<ReadDayPager rows={fixture.data.slice(0,50)} discovery={[]} sources={[]} offset={0} nextCursor="next" loadMore={async()=>({rows:fixture.data.slice(50,100),next:null})} />));
    assert.ok(!document.body.textContent?.includes("50\u00a0times"),"an unfinished page must not present its partial quantity as the day total");
    await act(async()=>document.querySelector("button")?.click());
    assert.equal(document.querySelectorAll("li").length,1);assert.ok(document.body.textContent?.includes("100\u00a0times"));
  } finally {await act(async()=>root.unmount());Object.assign(globalThis,previous);dom.window.close();}
});

test("a failed activity page can be retried", async () => {
  const { ReadDayPager } = await import("../activity/day/read-day-pager.tsx");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/activity/day" });
  const previous = { document: globalThis.document, window: globalThis.window, HTMLElement: globalThis.HTMLElement, Element: globalThis.Element };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element });
  const root = createRoot(document.getElementById("root") as HTMLElement);
  let calls = 0;
  try {
    await act(async () => root.render(<ReadDayPager rows={[]} discovery={[]} sources={[]} offset={0} nextCursor="next" loadMore={async () => { if (++calls === 1) throw new Error("offline"); return { rows: [], next: null }; }} />));
    await act(async () => document.querySelector("button")?.click());
    assert.equal(document.querySelector("button")?.textContent, "Try again");
    await act(async () => document.querySelector("button")?.click());
    assert.equal(calls, 2);
    assert.equal(document.querySelector("button"), null);
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});

test("the Earlier control is a labelled button, not a bare word that reads as an empty heading",async()=>{
  const dom=new JSDOM('<div id="root"></div>',{url:"https://console.example/activity"});
  const previous={document:globalThis.document,window:globalThis.window,HTMLElement:globalThis.HTMLElement,Element:globalThis.Element};
  Object.assign(globalThis,{document:dom.window.document,window:dom.window,HTMLElement:dom.window.HTMLElement,Element:dom.window.Element});
  const root=createRoot(document.getElementById("root") as HTMLElement);
  try{
    await act(async () => root.render(
      <PersonDateProvider settings={{ language: "en-GB", zone: 0 }}><AppendHistory initial={{ items:[{key:"today",order:"2",content:<p>Today</p>}], next: "page2" }} label="Earlier" load={() => Promise.resolve({ items:[{key:"yesterday",order:"1",content:<p>Yesterday</p>}], next: null })} /></PersonDateProvider>
    ));
    const button=document.querySelector("button");
    assert.equal(button?.textContent,"Show earlier days");
    assert.doesNotMatch(button?.className ?? "",/rr-g-btn--quiet/);
    assert.doesNotMatch(document.body.textContent ?? "",/\bEarlier\b/u);
    await act(async () => { button?.click(); await Promise.resolve(); });
    assert.ok(document.body.textContent?.includes("Yesterday"),"the records stay reachable");
    assert.equal(document.querySelector("button"),null,"nothing is left to ask for once history has ended");
  }finally{
    await act(async () => root.unmount());
    Object.assign(globalThis,previous);
    dom.window.close();
  }
});

test("a moving day boundary keeps the days already loaded without duplicates", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/sync-history" });
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  const root = createRoot(document.getElementById("root")!);
  const page = (days: string[], next: string | null) => ({
    items: days.map(day => ({ key:day, order:day, content: <p>{day}</p> })),
    next,
  });
  const render = async (days: string[], next: string | null) =>
    act(async () => root.render(<AppendHistory initial={page(days, next)} label="Earlier" load={async cursor => {
      assert.equal(cursor, "2026-12-03");
      return page(["2026-12-02", "2026-12-01"], null);
    }} />));
  const shown = () => [...document.querySelectorAll("p")].map(p => p.textContent);
  try {
    await render(["2026-12-04", "2026-12-03"], "2026-12-03");
    await act(async () => document.querySelector("button")!.click());
    assert.deepEqual(shown(), ["2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"]);
    await render(["2026-12-05", "2026-12-04"], "2026-12-04");
    assert.deepEqual(shown(), ["2026-12-05", "2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"], "the displaced day remains between the new head and the loaded page");
    await render(["2026-12-04", "2026-12-03"], "2026-12-03");
    assert.deepEqual(shown(), ["2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"], "the head day is not duplicated if the boundary moves back");
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
});

async function movingListFixture(run: (root: ReturnType<typeof createRoot>) => Promise<void>) {
  const dom=new JSDOM('<div id="root"></div>',{url:"https://console.example/sync-history"});
  const previous={document:globalThis.document,window:globalThis.window,HTMLElement:globalThis.HTMLElement,Element:globalThis.Element,self:globalThis.self};
  Object.assign(globalThis,{document:dom.window.document,window:dom.window,HTMLElement:dom.window.HTMLElement,Element:dom.window.Element,self:dom.window});
  const root=createRoot(document.getElementById("root")!);
  try { await run(root); } finally {await act(async()=>root.unmount());Object.assign(globalThis,previous);dom.window.close();}
}
const date=(n:number)=>`2026-12-0${n}`;
const when=(n:number)=>`2026-12-08T0${n}:00:00Z`;
const body=()=>document.body.textContent ?? "";
const append=async()=>act(async()=>document.querySelector("button")!.click());

test("one day's syncs retain displaced rows, drop removed ones and replace the head",async()=>{
 const {syncDayItems}=await import("../syncs/day/sync-day-view.tsx");
 const page=(ids:number[],next:string|null,updated=false)=>({
   items:syncDayItems({name:"Fixture",day:date(8),offset:0,rows:ids.map(n=>({id:`sync-${n}`,history_id:String(n),connection_id:"fixture-source",connector_id:"fixture",at:when(n),started_at:when(n),completed_at:when(n),outcome:"finished",records:updated && n===4 ? 44 : n,trigger:"scheduled",cause:null,missing:[]}))}),next
 });
 await movingListFixture(async root=>{
   const render=(ids:number[],key="a",updated=false)=>act(async()=>root.render(<AppendHistory key={key} initial={page(ids,"next",updated)} load={async()=>page([1],null)} label="Show more" />));
   const ids=()=>[...document.querySelectorAll('a[data-row="sync"]')].map(a=>a.getAttribute("href")?.match(/sync-\d/)?.[0]);
   await render([5,4,3,2]);await append();
   await render([6,4,3],"a",true);
   assert.deepEqual(ids(),["sync-6","sync-4","sync-3","sync-2","sync-1"]);
   assert.match(body(),/44/);
   await render([5,4,3,2],"b");
   await render([6,4,3],"b",true);
   assert.deepEqual(ids(),["sync-6","sync-4","sync-3"]);
 });
});

test("a loaded row that the newest page showed again keeps its newer content after it leaves that page",async()=>{
 const {mergeHistory}=await import("./merge-history.ts");
 const row=(n:number,content:string)=>({key:String(n),order:String(n),content});
 const loaded=[row(1,"old")];
 const second=[row(3,"3"),row(1,"new")];
 const third=[row(5,"5"),row(4,"4")];
 const after=mergeHistory(third,loaded,[],second,true,(_older,newer)=>newer);
 assert.deepEqual(after.items.map(item=>item.content),["5","4","3","new"]);
 const later=mergeHistory([row(6,"6"),row(5,"5")],loaded,after.bridged,third,true,(_older,newer)=>newer);
 assert.deepEqual(later.items.map(item=>item.content),["6","5","4","3","new"]);
});

test("Activity days bridge the displaced day and join overlapping day rows once",async()=>{
 const {activityHistoryItems}=await import("../activity/activity-view.tsx");
 const {buildAppPractice}=await import("../apps/app-practice.ts");
 const app=buildAppPractice("one").apps[0]!;
 const page=(days:number[],next:string|null,updated=false,olderLook=false)=>({
   items:activityHistoryItems({rows:days.map(n=>({app,client_id:app.clientIds[0]!,day:date(n),reads:updated && n===4?44:n,across_sources:n,last_at:`${date(n)}T12:00:00Z`,permission_refusals:0,sources:[]})),changes:[],looks:olderLook?[{id:"fixture-look",client_id:app.clientIds[0]!,grant_id:"fixture",day:date(1),at:`${date(1)}T13:00:00Z`}]:[],apps:[app],sources:[],offset:0,language:"en-US",now:Date.parse("2026-12-08T00:00:00Z")}),next
 });
 await movingListFixture(async root=>{
   const render=(ids:number[],key="a",updated=false)=>act(async()=>root.render(<AppendHistory key={key} initial={page(ids,"next",updated,false)} load={async()=>page([1],null,false,true)} label="Earlier" />));
   const days=()=>[...document.querySelectorAll("section[id]")].map(x=>x.id);
   await render([5,4,3,2]);await append();
   await render([6,4,3],"a",true);
   assert.deepEqual(days(),[date(6),date(4),date(3),date(2),date(1)]);
   assert.match(body(),/44/);
   assert.equal((body().match(/looked at the list/g)??[]).length,1);
   await render([6,4,3,1],"a",true);
   assert.equal(days().filter(day=>day===date(1)).length,1,"overlapping day has one group");
   assert.equal((body().match(/looked at the list/g)??[]).length,1,"loaded look joins refreshed day");
   await render([5,4,3,2],"b");
   await render([6,4,3],"b",true);
   assert.deepEqual(days(),[date(6),date(4),date(3)]);
 });
});

test("one day's read rows bridge and refresh cursor before any append",async()=>{
 const {ReadDayPager}=await import("../activity/day/read-day-pager.tsx");
 const {readPractice}=await import("./practice.ts");
 const fixture=readPractice("eighty");if(fixture.mode!=="reads") throw Error("fixture");
 const rows=(ids:number[],updated=false)=>ids.map(n=>({...fixture.data[0]!,id:`row-${n}`,at:when(n),shape:"record_list",record_kind:`kind_${n}`,records:updated && n===4?44:n,refused:false,reason:null}));
 await movingListFixture(async root=>{
   let seenCursor="";
   const render=(ids:number[],key="a",updated=false,cursor="next")=>act(async()=>root.render(<ReadDayPager key={key} rows={rows(ids,updated)} discovery={[]} sources={[]} offset={0} nextCursor={cursor} loadMore={async c=>{seenCursor=c;return {rows:rows([1]),next:null};}} />));
   await render([5,4,3,2]);await append();
   await render([6,4,3],"a",true);
   const readCount=()=>document.querySelectorAll("li").length;
   assert.equal(readCount(),5);
   assert.match(body(),/44/);
   // New head alone has three rows, followed by its newest cursor.
   await render([5,4,3,2],"b");
   await render([6,4,3],"b",true,"new-cursor");
   assert.equal(readCount(),3);
   await append();
   assert.equal(seenCursor,"new-cursor");
   assert.equal(readCount(),4);
 });
});
