// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleTimeout } from "./visible-timeout.ts";
test("toast budget advances only while visible and cleanup cancels the timer", context => {
 context.mock.timers.enable({ apis:["Date","setTimeout"] });
 const page = Object.assign(new EventTarget(), {hidden:false});
 let calls=0;
 const cancel = visibleTimeout(page, () => calls++, 8000);
 context.mock.timers.tick(3000);
 page.hidden=true;page.dispatchEvent(new Event("visibilitychange"));
 context.mock.timers.tick(20000);assert.equal(calls,0);
 page.hidden=false;page.dispatchEvent(new Event("visibilitychange"));
 context.mock.timers.tick(4999);assert.equal(calls,0);
 context.mock.timers.tick(1);assert.equal(calls,1);cancel();
 const cancelNext = visibleTimeout(page, () => calls++, 8000);cancelNext();
 context.mock.timers.tick(8000);assert.equal(calls,1);
});
