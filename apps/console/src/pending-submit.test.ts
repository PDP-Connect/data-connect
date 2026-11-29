import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";

test("submit immediately shows pending, preserves its value, blocks a second submit and permits retry", async () => {
 const dom = new JSDOM('<div id="root"></div>', { url:"http://localhost" });
 Object.assign(globalThis, { React, window:dom.window, document:dom.window.document, FormData:dom.window.FormData, IS_REACT_ACT_ENVIRONMENT:true });
 const { createRoot } = await import("react-dom/client");
 const { PendingSubmit } = await import("../../../reference-implementation/vendor/brand-react/src/pending-submit.tsx");
 const Control = process.env.PENDING_BASELINE ? "button" : PendingSubmit;
 const container = dom.window.document.querySelector("#root")!;
 const root = createRoot(container);
 let release!: () => void;
 let calls = 0;
 let sent: FormData | undefined;
 const action = async (data: FormData) => { calls++; sent=data; await new Promise<void>(resolve => {release=resolve}); };
 try {
  await act(async () => root.render(React.createElement("form", {action}, React.createElement(Control,{name:"intent",value:"save",type:"submit"},"Save"), React.createElement(Control,{name:"intent",value:"cancel",type:"submit"},"Cancel"))));
  const form = container.querySelector("form")!;
  const button = container.querySelector("button")!;
  const submit = () => form.dispatchEvent(new dom.window.SubmitEvent("submit", {bubbles:true,cancelable:true,submitter:button}));
  await act(async () => {submit();submit()});
  assert.equal(calls,1);
  assert.equal(sent?.get("intent"),"save");
  assert.equal(button.disabled,true);
  assert.equal(button.textContent,"Working…");
  await act(async () => release());
  assert.equal(button.disabled,false);
  assert.equal(button.textContent,"Save");
  await act(async () => submit());
  assert.equal(calls,2);
  await act(async () => release());
 } finally {await act(async () => root.unmount());dom.window.close()}
});

test("native POST locks every submit control after preserving the submitter", async () => {
 const dom = new JSDOM('<div id="root"></div>', { url:"http://localhost" });
 Object.assign(globalThis, { React, window:dom.window, document:dom.window.document, FormData:dom.window.FormData, IS_REACT_ACT_ENVIRONMENT:true });
 const { createRoot } = await import("react-dom/client");
 const { PendingSubmit } = await import("../../../reference-implementation/vendor/brand-react/src/pending-submit.tsx");
 const root = createRoot(dom.window.document.querySelector("#root")!);
 try {
  await act(async () => root.render(React.createElement("form", {action:"/next",method:"post"},
   React.createElement(PendingSubmit,{name:"intent",value:"save"},"Save"),
   React.createElement(PendingSubmit,{name:"intent",value:"other"},"Other"))));
  const form = dom.window.document.querySelector("form")!;
  const buttons = [...form.querySelectorAll("button")];
  const submit = () => new dom.window.SubmitEvent("submit",{bubbles:true,cancelable:true,submitter:buttons[1]});
  const first=submit();
  await act(async () => {
   form.dispatchEvent(first);
   assert.equal(new dom.window.FormData(form,buttons[1]).get("intent"),"other");
  });
  assert.equal(first.defaultPrevented,false);
  assert.ok(buttons.every(button=>button.disabled && button.textContent==="Working…"));
  const next=submit();await act(async()=>{form.dispatchEvent(next)});assert.equal(next.defaultPrevented,true);
 } finally {await act(async()=>root.unmount());dom.window.close()}
});
