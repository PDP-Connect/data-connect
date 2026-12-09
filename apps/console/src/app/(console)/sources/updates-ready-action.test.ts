// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { runUpdatesSequentially } from "./updates-ready-action.ts";

test("runs every update sequentially and keeps each returned reason", async () => {
  const order: string[] = [];
  const asked: string[] = [];
  const result = await runUpdatesSequentially(
    ["alpha", "beta", "gamma", "delta"].map((id) => ({ connectorId: id, connectorKey: id, digest: `sha256:${id}` })),
    async (connectorId, digest) => {
      asked.push(`${connectorId}=${digest}`);
      order.push(`start:${connectorId}`);
      if (connectorId === "beta") return { ok: false, message: "failed", reason: "verification" };
      if (connectorId === "gamma") throw new Error("failure");
      order.push(`finish:${connectorId}`);
      return { ok: true, version: "2.0.0" };
    }
  );
  assert.deepEqual(order, ["start:alpha", "finish:alpha", "start:beta", "start:gamma", "start:delta", "finish:delta"]);
  assert.deepEqual(asked, ["alpha=sha256:alpha", "beta=sha256:beta", "gamma=sha256:gamma", "delta=sha256:delta"], "each update asks for the release its row showed");
  assert.deepEqual(Object.fromEntries(result), {
    alpha: { ok: true, version: "2.0.0" },
    beta: { ok: false, message: "failed", reason: "verification" },
    gamma: { ok: false, message: "", reason: "unknown" },
    delta: { ok: true, version: "2.0.0" },
  });
});
