// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `grant` is a reply-only member of the granted authorization detail. Parsing a detail that arrives from
 * elsewhere must not carry it through, so nothing downstream can read an unchecked grant out of it.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { parseGrantedAuthorizationDetail } from "../server/source-approved-authorization.ts";

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL(`./seam-spike/fixtures/pr89/${name}`, import.meta.url), "utf8")
  ) as Record<string, unknown>;
}

test("parsing a granted detail drops a `grant` member instead of passing it through", () => {
  const declaration = fixture("source.json");
  const detail = { ...fixture("rar-approved.json"), grant: { grant_id: "grt_attacker", subject: { id: "cin_x" } } };
  const parsed = parseGrantedAuthorizationDetail(detail, declaration);
  assert.equal("grant" in parsed.detail, false);
  assert.deepEqual(parsed.detail.streams, (fixture("rar-approved.json") as { streams: unknown }).streams);
});
