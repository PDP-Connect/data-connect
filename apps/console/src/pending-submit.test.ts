// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await act(async () => { form.requestSubmit(); });
  assert.equal(calls,1);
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
   React.createElement("input",{type:"hidden",name:"context",value:"native-check"}),
   React.createElement("input",{name:"title",defaultValue:"Example"}),
   React.createElement(PendingSubmit,{name:"intent",value:"save"},"Save"),
   React.createElement(PendingSubmit,{name:"intent",value:"other"},"Other"))));
  const form = dom.window.document.querySelector("form")!;
  const buttons = [...form.querySelectorAll("button")];
  const submit = () => new dom.window.SubmitEvent("submit",{bubbles:true,cancelable:true,submitter:buttons[1]});
  const first=submit();
  await act(async () => {
   form.dispatchEvent(first);
   assert.equal(new dom.window.FormData(form,buttons[1]).get("intent"),"other");
   assert.equal(new dom.window.FormData(form,buttons[1]).get("context"),"native-check");
   assert.equal(new dom.window.FormData(form,buttons[1]).get("title"),"Example");
   await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.equal(first.defaultPrevented,false);
  assert.ok(buttons.every(button=>button.disabled && button.textContent==="Working…"));
  const next=submit();await act(async()=>{form.dispatchEvent(next)});assert.equal(next.defaultPrevented,true);
 } finally {await act(async()=>root.unmount());dom.window.close()}
});

test("a cancelled React submit releases both controls and permits another attempt", async () => {
 const dom = new JSDOM('<div id="root"></div>', { url:"http://localhost" });
 Object.assign(globalThis, { React, window:dom.window, document:dom.window.document, FormData:dom.window.FormData, IS_REACT_ACT_ENVIRONMENT:true });
 const { createRoot } = await import("react-dom/client");
 const { PendingSubmit } = await import("../../../reference-implementation/vendor/brand-react/src/pending-submit.tsx");
 const root = createRoot(dom.window.document.querySelector("#root")!);
 let calls=0;
 try {
  await act(async () => root.render(React.createElement("form", { onSubmit(event: React.FormEvent) { calls++; event.preventDefault(); } },
   React.createElement(PendingSubmit,{name:"intent",value:"save"},"Save"),
   React.createElement(PendingSubmit,{name:"intent",value:"other"},"Other"))));
  const form=dom.window.document.querySelector("form")!;
  const buttons=[...form.querySelectorAll("button")];
  const [firstButton, secondButton] = buttons;
  assert.ok(firstButton);
  assert.ok(secondButton);
  await act(async()=>{firstButton.click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(calls,1);
  assert.deepEqual(buttons.map(button=>button.disabled),[false,false]);
  await act(async()=>{secondButton.click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(calls,2);
  assert.deepEqual(buttons.map(button=>button.disabled),[false,false]);
 } finally {await act(async()=>root.unmount());dom.window.close()}
});

test("pageshow releases native POST controls restored from browser history", async () => {
 const dom = new JSDOM('<div id="root"></div>', { url:"http://localhost" });
 Object.assign(globalThis, { React, window:dom.window, document:dom.window.document, FormData:dom.window.FormData, IS_REACT_ACT_ENVIRONMENT:true });
 const { createRoot } = await import("react-dom/client");
 const { PendingSubmit } = await import("../../../reference-implementation/vendor/brand-react/src/pending-submit.tsx");
 const root=createRoot(dom.window.document.querySelector("#root")!);
 try {
  await act(async()=>root.render(React.createElement("form",{action:"/next",method:"post"},React.createElement(PendingSubmit,null,"Save"),React.createElement(PendingSubmit,null,"Other"))));
  const form=dom.window.document.querySelector("form")!;
  const buttons=[...form.querySelectorAll("button")];
  const submit=()=>form.dispatchEvent(new dom.window.SubmitEvent("submit",{bubbles:true,cancelable:true,submitter:buttons[1]}));
  await act(async()=>{submit();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.deepEqual(buttons.map(button=>button.disabled),[true,true]);
  await act(async()=>dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pageshow",{persisted:true})));
  assert.deepEqual(buttons.map(button=>button.disabled),[false,false]);
  await act(async()=>{submit();dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pageshow",{persisted:true}));await new Promise(resolve=>setTimeout(resolve,0));});
  assert.deepEqual(buttons.map(button=>button.disabled),[false,false]);
  await act(async()=>{assert.equal(submit(),true);await new Promise(resolve=>setTimeout(resolve,0));});
  assert.deepEqual(buttons.map(button=>button.disabled),[true,true]);
 } finally {await act(async()=>root.unmount());dom.window.close()}
});

test("native validation prevents an invalid form from locking its controls", async () => {
 const dom = new JSDOM('<div id="root"></div>', { url:"http://localhost" });
 Object.assign(globalThis, { React, window:dom.window, document:dom.window.document, FormData:dom.window.FormData, IS_REACT_ACT_ENVIRONMENT:true });
 const { createRoot } = await import("react-dom/client");
 const { PendingSubmit } = await import("../../../reference-implementation/vendor/brand-react/src/pending-submit.tsx");
 const root=createRoot(dom.window.document.querySelector("#root")!);
 let calls=0;
 try {
  await act(async()=>root.render(React.createElement("form",{onSubmit(event: React.FormEvent){calls++;event.preventDefault();}},React.createElement("input",{required:true,name:"name"}),React.createElement(PendingSubmit,null,"Save"),React.createElement(PendingSubmit,null,"Other"))));
  const buttons=[...dom.window.document.querySelectorAll("button")];
  const secondButton = buttons[1];
  assert.ok(secondButton);
  await act(async()=>{secondButton.click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(calls,0);
  assert.deepEqual(buttons.map(button=>button.disabled),[false,false]);
 } finally {await act(async()=>root.unmount());dom.window.close()}
});

test("an action that finishes immediately does not leave the button disabled", async () => {
 const dom = new JSDOM('<div id="root"></div>', { url:"http://localhost" });
 Object.assign(globalThis, { React, window:dom.window, document:dom.window.document, FormData:dom.window.FormData, IS_REACT_ACT_ENVIRONMENT:true });
 const { createRoot } = await import("react-dom/client");
 const { PendingSubmit } = await import("../../../reference-implementation/vendor/brand-react/src/pending-submit.tsx");
 const root = createRoot(dom.window.document.querySelector("#root")!);
 let calls=0;
 try {
  await act(async () => root.render(React.createElement("form", {action: () => { calls++; }}, React.createElement(PendingSubmit,{name:"intent",value:"save",type:"submit"},"Save"))));
  const form=dom.window.document.querySelector("form")!;
  const button=dom.window.document.querySelector("button")!;
  const submit=()=>form.dispatchEvent(new dom.window.SubmitEvent("submit",{bubbles:true,cancelable:true,submitter:button}));
  await act(async()=>{submit();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(calls,1);
  assert.equal(button.disabled,false);
  assert.equal(button.textContent,"Save");
  await act(async()=>{submit();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(calls,2);
 } finally {await act(async()=>root.unmount());dom.window.close()}
});
