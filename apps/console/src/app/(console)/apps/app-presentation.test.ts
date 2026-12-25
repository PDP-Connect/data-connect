// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { presentAppRegistrations } from "./app-presentation.ts";

test("a list of one state still says the newest read over every registration of the app", () => {
  const identity = "[\"https://app.example\",\"Atlas\"]";
  const reading = { hrefId: "new", lastRead: "2026-12-01T00:00:00Z", sources: [], state: "reading" as const, presentationIdentity: identity };
  const stopped = { hrefId: "old", lastRead: "2026-12-20T00:00:00Z", sources: [], state: "stopped" as const, presentationIdentity: identity };
  assert.equal(presentAppRegistrations([reading], [reading, stopped])[0]?.lastRead, "2026-12-20T00:00:00Z");
  assert.equal(presentAppRegistrations([reading, stopped])[0]?.lastRead, "2026-12-20T00:00:00Z");
});
