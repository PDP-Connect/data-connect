// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {JSDOM} from "jsdom";
import {CalendarDateInput} from "./calendar-date-input.tsx";
import {PersonDateProvider} from "./person-date-context.tsx";
Object.assign(globalThis,{React});
// The year is left out in the current year, so the date is checked with and without it.
for(const [value,display] of [["","Choose a date"],["2026-11-25",/^(?:.*)25\u00a0Nov(?: 2026)?(?:.*)$/]] as const) {
 test(`calendar date keeps its native ISO contract: ${value}`,()=>{
  const dom=new JSDOM(renderToStaticMarkup(<PersonDateProvider settings={{language:"en-GB",zone:0}}><form><CalendarDateInput name="date" defaultValue={value} aria-label="Date" /></form></PersonDateProvider>));
  const input=dom.window.document.querySelector("input");assert.ok(input);
  assert.equal(input.type,"date");assert.equal(input.value,value);
  assert.equal(new dom.window.FormData(input.form ?? undefined).get("date"),value);
  const text=dom.window.document.body.textContent ?? "";assert.ok(typeof display==="string" ? text.includes(display) : display.test(text),text);dom.window.close();
 });
}
