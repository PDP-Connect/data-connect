// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer, type RequestListener } from "node:http";
import { createRequire } from "node:module";
import { HOSTED_UI_CSS } from "../server/hosted-ui.ts";
import { mountHostedUiCss } from "../server/routes/hosted-ui-asset.ts";

test("hosted fonts serve only content-addressed brand files", async () => {
  const app = createRequire(import.meta.url)("express")() as RequestListener & Parameters<typeof mountHostedUiCss>[0];
  mountHostedUiCss(app);
  const server = createServer(app).listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    for (const name of ["InterVariable.ttf", "InterVariable-Italic.ttf"]) {
      const bytes = readFileSync(new URL(`../vendor/brand/fonts/${name}`, import.meta.url));
      const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      const url = `/__pdpp/fonts/${name.replace(".ttf", `.${hash}.ttf`)}`;
      assert.ok(HOSTED_UI_CSS.includes(url), "CSS loads the exact versioned font");
      const response = await fetch(base + url);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "font/ttf");
      assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
    for (const path of ["unknown.ttf", "InterVariable.ttf", "%2e%2e%2fpackage.json", "..%2f..%2fpublic%2ffonts%2fInterVariable.ttf"]) {
      assert.equal((await fetch(`${base}/__pdpp/fonts/${path}`)).status, 404);
    }
    assert.match(HOSTED_UI_CSS, /font-display:\s*swap/);
    assert.match(HOSTED_UI_CSS, /font-style:\s*italic/);
    assert.match(HOSTED_UI_CSS, /--font-sans:\s*"Inter Variable", ui-sans-serif, system-ui, sans-serif/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
