// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  containsTarget,
  normalizeReply,
  redDrift,
  sameRefusal,
  unknownTarget,
} from "./helpers/people/server-isolation.ts";

const PUBLIC_ID = /^[A-Za-z0-9_-]{16}$/;

test("unknown targets retain valid public-id and URI shapes", () => {
  const session = "abcdefghijklmnop";
  assert.match(unknownTarget(session), PUBLIC_ID);
  assert.notEqual(unknownTarget(session), session);
  assert.equal(unknownTarget("urn:pdpp:request:dc_123456"), "urn:pdpp:request:dc_123450");
});

test("B's marker must be distinct from a shared word or another identifier", () => {
  assert.equal(containsTarget('{"kind":"owner_browser"}', "owner_b"), false);
  assert.equal(containsTarget('{"subject":"owner_b"}', "owner_b"), true);
  assert.equal(containsTarget('{"link":"/connections/cin_people_b"}', "cin_people_b"), true);
});

test("only the error's echoed id and request id are blanked", () => {
  const reply = (id: string, request: string) => ({
    body: { error: { code: "not_found", message: `No connection ${id}`, request_id: request } },
    status: 404,
  });
  assert.ok(sameRefusal(reply("b", "req1"), reply("unknown", "req2"), ["b"], ["unknown"]));
  assert.deepEqual(normalizeReply({ body: { id: "b", updated_at: "today" }, status: 200 }, ["b"]), {
    body: { id: "b", updated_at: "today" },
    status: 200,
  });
});

test("status, error code, message, and shape differences each remain RED", () => {
  const baseline = { body: { error: { code: "not_found", message: "Missing" } }, status: 404 };
  for (const different of [
    { ...baseline, status: 403 },
    { body: { error: { code: "forbidden", message: "Missing" } }, status: 404 },
    { body: { error: { code: "not_found", message: "Exists" } }, status: 404 },
    { body: { error: { code: "not_found", detail: null, message: "Missing" } }, status: 404 },
  ]) {
    assert.equal(sameRefusal(different, baseline, ["b"], ["unknown"]), false, JSON.stringify(different));
  }
  assert.equal(
    sameRefusal({ body: { code: "b" }, status: 404 }, { body: { code: "unknown" }, status: 404 }, ["b"], ["unknown"]),
    false
  );
});

test("the route ratchet rejects new red and stale red in either direction", () => {
  assert.deepEqual(redDrift(["old"], ["new"]), { newRed: ["new"], noLongerRed: ["old"] });
  assert.deepEqual(redDrift(["same"], ["same"]), { newRed: [], noLongerRed: [] });
});
