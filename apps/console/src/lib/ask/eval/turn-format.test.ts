// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEV_SET } from "./dev-set/index.ts";
import { validateConversation, validateConversations } from "./turn-format.ts";

const clone = <T>(v: T): T => structuredClone(v);
const base = () => clone(DEV_SET[0]);

describe("expected-turn format validator", () => {
  it("accepts every dev-set conversation", () => {
    assert.deepEqual(validateConversations(DEV_SET), []);
  });

  it("rejects what is not a conversation, without echoing it", () => {
    assert.deepEqual(validateConversation("SECRET-VALUE"), [{ code: "not-an-object", path: "$" }]);
    assert.deepEqual(validateConversations({}), [{ code: "not-an-array", path: "$" }]);
  });

  it("rejects an unknown action kind", () => {
    const c = base() as any;
    c.turns[0].action = { kind: "guess" };
    const errors = validateConversation(c);
    assert.ok(errors.length > 0);
    assert.ok(errors.every((e) => e.path.startsWith("$")));
  });

  it("rejects an unknown sentence pattern", () => {
    const c = base() as any;
    c.turns[0].pattern = { kind: "free-prose", text: "PRIVATE-VALUE" };
    assert.ok(validateConversation(c).length > 0);
  });

  it("rejects duplicate conversation ids", () => {
    const errors = validateConversations([DEV_SET[0], DEV_SET[0]]);
    assert.ok(errors.some((e) => e.code === "duplicate-id"));
  });

  it("never puts a value into an error", () => {
    const c = base() as any;
    c.id = "PRIVATE-VALUE";
    c.turns[0].pattern = { kind: "PRIVATE-VALUE" };
    assert.doesNotMatch(
      JSON.stringify([...validateConversation(c), ...validateConversations([c, c])]),
      /PRIVATE-VALUE/
    );
  });
});
