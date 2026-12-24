// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { isClientEventToken, openClientEventToken, sealClientEventToken } from "../server/client-event-tokens.ts";

const key = randomBytes(32);
const app = { connectorInstanceId: "cin_1", grantId: "grant_1", stream: "messages", subjectId: "owner_a" };

test("an event token opens for its own reader, stream and connection only", () => {
  const token = sealClientEventToken(key, app, 41);
  assert.equal(isClientEventToken(token), true);
  assert.equal(openClientEventToken(key, app, token), 41);
  for (const other of [
    { ...app, grantId: "grant_2" },
    { ...app, grantId: null },
    { ...app, stream: "contacts" },
    { ...app, connectorInstanceId: "cin_2" },
  ]) {
    assert.equal(openClientEventToken(key, other, token), null, JSON.stringify(other));
  }
  assert.equal(openClientEventToken(randomBytes(32), app, token), null, "another server's key");
});

test("an owner agent's token belongs to one person", () => {
  const agent = { ...app, grantId: null };
  const token = sealClientEventToken(key, agent, 3);
  assert.equal(openClientEventToken(key, agent, token), 3);
  assert.equal(openClientEventToken(key, { ...agent, subjectId: "owner_b" }, token), null);
});

test("a token says nothing about the position and no changed token opens", () => {
  const token = sealClientEventToken(key, app, 7);
  assert.notEqual(sealClientEventToken(key, app, 7), token, "the same position gives a different token");
  assert.equal(sealClientEventToken(key, app, 2 ** 40).length, token.length, "the length does not tell the position");
  const bytes = Buffer.from(token.slice(4), "base64url");
  for (let i = 0; i < bytes.length; i += 1) {
    const changed = Buffer.from(bytes);
    changed[i] = (changed[i] ?? 0) ^ 1;
    assert.equal(openClientEventToken(key, app, `pde_${changed.toString("base64url")}`), null, `byte ${i}`);
  }
  assert.equal(openClientEventToken(key, app, "pde_"), null);
  assert.equal(openClientEventToken(key, app, `${token}AAAA`), null);
});
