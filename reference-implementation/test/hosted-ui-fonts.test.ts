// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { HOSTED_UI_CSS } from "../server/hosted-ui.ts";
import { mountHostedUiCss } from "../server/routes/hosted-ui-asset.ts";
import { closeHttpServer } from "./helpers/close-test-server.ts";

const SWAP_FONT = /font-display:\s*swap/;
const ITALIC_FONT = /font-style:\s*italic/;
const TOKEN_FONT_FAMILY = /--font-sans:\s*var\(--approval-font-family\)/;
const LOCAL_TITLE_SIZE = /rr-g-page__title\)\s*\{\s*font-size:\s*24px/;

test("hosted fonts serve only content-addressed brand files", async () => {
  const app = createRequire(import.meta.url)("express")() as RequestListener & Parameters<typeof mountHostedUiCss>[0];
  mountHostedUiCss(app);
  const server = createServer(app).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await Promise.all(
      ["InterVariable.ttf", "InterVariable-Italic.ttf"].map(async (name) => {
        const bytes = readFileSync(new URL(`../vendor/brand/fonts/${name}`, import.meta.url));
        const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        const url = `/__pdpp/fonts/${name.replace(".ttf", `.${hash}.ttf`)}`;
        assert.ok(HOSTED_UI_CSS.includes(url), "CSS loads the exact versioned font");
        const response = await fetch(base + url);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "font/ttf");
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      })
    );
    await Promise.all(
      ["unknown.ttf", "InterVariable.ttf", "%2e%2e%2fpackage.json", "..%2f..%2fpublic%2ffonts%2fInterVariable.ttf"].map(
        async (path) => {
          assert.equal((await fetch(`${base}/__pdpp/fonts/${path}`)).status, 404);
        }
      )
    );
    const stylesheet = await fetch(`${base}/__pdpp/hosted-ui.css`);
    assert.equal(stylesheet.status, 200);
    assert.equal(stylesheet.headers.get("content-type"), "text/css; charset=utf-8");
    assert.equal(stylesheet.headers.get("x-content-type-options"), "nosniff");
    assert.equal(stylesheet.headers.get("cache-control"), "public, max-age=300");
    assert.equal(await stylesheet.text(), HOSTED_UI_CSS);
    assert.match(HOSTED_UI_CSS, SWAP_FONT);
    assert.match(HOSTED_UI_CSS, ITALIC_FONT);
    assert.match(HOSTED_UI_CSS, TOKEN_FONT_FAMILY);
  } finally {
    await closeHttpServer(server);
  }
});

test("approval pages and console grammar share the approval type roles", () => {
  const tokens = readFileSync(new URL("../vendor/brand/styles/tokens/approval-type.css", import.meta.url), "utf8");
  assert.ok(HOSTED_UI_CSS.includes(tokens));
  for (const role of [
    "title-size",
    "row-size",
    "meta-size",
    "action-size",
    "control-size",
    "title-tracking",
    "row-weight",
    "font-synthesis",
    "action-leading",
  ]) {
    assert.ok(HOSTED_UI_CSS.includes(`var(--approval-${role})`), role);
  }
  assert.match(HOSTED_UI_CSS, TOKEN_FONT_FAMILY);
  const grammar = readFileSync(new URL("../../apps/console/src/styles/grammar-tokens.css", import.meta.url), "utf8");
  assert.ok(grammar.includes("vendor/brand/styles/tokens/approval-type.css"));
  for (const role of ["row-size", "meta-size", "action-size", "control-size"]) {
    assert.ok(grammar.includes(`var(--approval-${role})`), role);
  }
  const sharedPage = readFileSync(new URL("../vendor/brand/styles/approval-page.css", import.meta.url), "utf8");
  assert.ok(HOSTED_UI_CSS.includes(sharedPage));
  assert.ok(grammar.includes("vendor/brand/styles/approval-page.css"));
  const picker = readFileSync(
    new URL("../../apps/console/src/components/consent-screen/consent-screen.module.css", import.meta.url),
    "utf8"
  );
  for (const role of [
    "font-features",
    "font-variations",
    "optical-sizing",
    "font-synthesis",
    "text-rendering",
    "control-rendering",
    "font-smoothing",
    "font-stretch",
    "font-kerning",
    "row-weight",
    "intro-size",
    "intro-leading",
    "action-leading",
  ]) {
    assert.ok(HOSTED_UI_CSS.includes(`var(--approval-${role})`), `server ${role}`);
    assert.ok((picker + sharedPage).includes(`var(--approval-${role})`), `picker ${role}`);
  }
  assert.ok(grammar.includes("var(--approval-title-tracking)"));
  assert.ok(picker.includes("--text-title: var(--approval-title-size)"));
  assert.doesNotMatch(picker, LOCAL_TITLE_SIZE);
});
