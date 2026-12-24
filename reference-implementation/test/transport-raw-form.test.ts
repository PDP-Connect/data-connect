// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../server/transport.ts";

type Res = { status: (code: number) => Res; json: (body: unknown) => unknown };

test("opted-in forms retain exact bytes and reject malformed UTF-8 and oversized bodies", async () => {
  const app = createApp();
  const contentType = "application/x-www-form-urlencoded; charset=UTF-8";
  const encoded = "grant_id=x%2By&grant_id=x+y&label=é&list%5Bname%5D=%25";
  let calls = 0;
  app.post("/raw-test", { rawForm: true, bodyLimit: Buffer.byteLength(encoded) }, (req: { body?: unknown }, res: Res) => {
    calls++;
    res.status(typeof req.body === "string" ? 200 : 400).json({ body: req.body });
  });
  app.post("/ordinary-test", (req: { body?: unknown }, res: Res) => res.json(req.body));
  const send = (url: string, payload: string | Buffer) =>
    app.inject({ method: "POST", url, headers: { "content-type": contentType }, payload });
  try {
    const raw = await send("/raw-test", encoded);
    assert.equal(raw.statusCode, 200);
    assert.deepEqual(raw.json(), { body: encoded });
    const invalid = await send("/raw-test", Buffer.from([0x78, 0x3d, 0xc3, 0x28]));
    assert.equal(invalid.statusCode, 400);
    assert.deepEqual(invalid.json(), { body: null });
    const oversize = await send("/raw-test", encoded + "x");
    assert.equal(oversize.statusCode, 413);
    assert.equal(calls, 2);
    const ordinary = await send("/ordinary-test", "filter%5Bfield%5D%5Bgte%5D=2");
    assert.equal(ordinary.statusCode, 200);
    assert.deepEqual(ordinary.json(), { filter: { field: { gte: "2" } } });
  } finally {
    await app.fastify.close();
  }
});
