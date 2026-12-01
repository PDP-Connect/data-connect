// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { blobScanLimitsFrom } from "../server/blob-scan-limits.ts";

test("blob scan defaults bound the whole traversal and keep omitted settings when one limit changes", () => {
  const { now, ...limits } = blobScanLimitsFrom({});
  assert.deepEqual(limits, { deadlineMs: 5000, maxCandidates: 4096, maxPages: 16 });
  assert.ok(Number.isFinite(now()));
  const clock = () => 3;
  const overridden = blobScanLimitsFrom({ blobReadBudget: { maxPages: 2, now: clock } });
  assert.deepEqual(overridden, { ...limits, maxPages: 2, now: clock });
});
