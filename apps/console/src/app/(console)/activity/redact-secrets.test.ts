// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./redact-secrets.ts";

// Risk: the Activity entry's "Raw report" prints event.data as JSON. A secret
// that sits inside a list, or under a differently cased or separated key, was
// printed in the clear. Oracle: serialise the result and look for sentinels.

test("redactSecrets hides a secret inside an array of objects", () => {
  const out = JSON.stringify(redactSecrets({ items: [{ access_token: "SENTINEL1", id: "keep-me" }] }));
  assert.ok(!out.includes("SENTINEL1"));
  assert.ok(out.includes("keep-me"));
});

test("redactSecrets matches keys without regard to case, dash or underscore", () => {
  const out = JSON.stringify(
    redactSecrets({
      Refresh_Token: "SENTINEL2",
      "access-token": "SENTINEL3",
      accessToken: "SENTINEL4",
      "DEVICE-CODE": "SENTINEL5",
    }),
  );
  for (const sentinel of ["SENTINEL2", "SENTINEL3", "SENTINEL4", "SENTINEL5"]) {
    assert.ok(!out.includes(sentinel), `${sentinel} leaked`);
  }
});

test("redactSecrets walks arrays nested in arrays and objects nested under arrays", () => {
  const out = JSON.stringify(
    redactSecrets({
      a: [[{ user_code: "SENTINEL6" }], [[{ deep: { Interaction_Response: "SENTINEL7" } }]]],
      b: { c: [{ d: [{ refresh_token: "SENTINEL8" }] }] },
    }),
  );
  for (const sentinel of ["SENTINEL6", "SENTINEL7", "SENTINEL8"]) {
    assert.ok(!out.includes(sentinel), `${sentinel} leaked`);
  }
});

test("redactSecrets keeps non-secret values, including scalars in arrays, and does not mutate its input", () => {
  const input = { n: 1, list: ["x", 2, null, true], nested: { ok: "yes", access_token: "SENTINEL9" } };
  const out = redactSecrets(input) as { list: unknown; nested: { ok: string } };
  assert.deepEqual(out.list, ["x", 2, null, true]);
  assert.equal(out.nested.ok, "yes");
  assert.equal(input.nested.access_token, "SENTINEL9");
});

test("redactSecrets hides authorization, password, client_secret and id_token values", () => {
  const out = JSON.stringify(
    redactSecrets({
      authorization: "SENTINEL10",
      Password: "SENTINEL11",
      client_secret: "SENTINEL12",
      "id-token": "SENTINEL13",
      nested: [{ clientSecret: "SENTINEL14" }],
    }),
  );
  for (const sentinel of ["SENTINEL10", "SENTINEL11", "SENTINEL12", "SENTINEL13", "SENTINEL14"]) {
    assert.ok(!out.includes(sentinel), `${sentinel} leaked`);
  }
});

test("redactSecrets keeps a field named code, which is too broad to hide", () => {
  const out = redactSecrets({ code: "keep-code", status_code: 200 }) as { code: string; status_code: number };
  assert.equal(out.code, "keep-code");
  assert.equal(out.status_code, 200);
});

test("redactSecrets hides a secret written inside a text value, such as a progress message", () => {
  const out = redactSecrets({
    message: "Signed in with access_token=SENTINEL15 for the first page",
    other: "Header Authorization: Bearer SENTINEL16 sent",
    json: '{"refresh_token": "SENTINEL17"}',
  }) as { message: string; other: string; json: string };
  const text = JSON.stringify(out);
  for (const sentinel of ["SENTINEL15", "SENTINEL16", "SENTINEL17"]) {
    assert.ok(!text.includes(sentinel), `${sentinel} leaked`);
  }
  assert.match(out.message, /for the first page/);
});

test("redactSecrets leaves ordinary text alone", () => {
  const out = redactSecrets({ message: "Fetched page 3 of 9, no password prompt needed" }) as { message: string };
  assert.equal(out.message, "Fetched page 3 of 9, no password prompt needed");
});

test("source: the Activity entry renders its raw report through redactSecrets and keeps no second copy", async () => {
  const page = await readFile(fileURLToPath(new URL("./[traceId]/page.tsx", import.meta.url)), "utf8");
  assert.ok(page.includes("JSON.stringify(redactSecrets(event.data)"));
  assert.ok(page.includes('from "../redact-secrets.ts"'));
  assert.ok(!page.includes("SECRET_KEYS"));
});
