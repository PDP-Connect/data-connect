// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { chartPointerIndex } from "./chart-pointer.ts";
test("captured chart pointers clamp to visible buckets past either boundary", () => {
 assert.equal(chartPointerIndex(0,100,200,10),0);
 assert.equal(chartPointerIndex(150,100,200,10),2);
 assert.equal(chartPointerIndex(300,100,200,10),9);
 assert.equal(chartPointerIndex(500,100,200,10),9);
 assert.equal(chartPointerIndex(100,100,0,10),0);
});
