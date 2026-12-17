// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";

import { __testOnly, servedRootLandingIfBrowser } from "../server/reference-root-landing.ts";
import { REACHABILITY_REQUEST_CONTEXT } from "../server/reachability-contract.ts";

const options = { providerName: "Test", referenceRevision: "test", role: "resource_server" };
const local = "http://localhost:3002";
const note = "Use the address shown above to open the console.";

test("console guidance is accurate for configured, held-route, and local addresses", () => {
  const cases = [
    { env: { PDPP_REFERENCE_ORIGIN: "https://ref.example" }, origin: "https://ref.example" },
    { env: { CONSOLE_PUBLIC_URL: "https://console.example" }, origin: "https://console.example" },
    { env: { PDPP_REFERENCE_ORIGIN: local }, origin: "https://route.example", published: "https://route.example" },
    { env: {}, origin: local, provenLocal: true },
  ];
  for (const { env, origin, published, provenLocal } of cases) {
    let html = "";
    const req = {
      headers: { accept: "text/html" },
      [REACHABILITY_REQUEST_CONTEXT]: {
        hosted: false, referenceOrigin: null, publishedOrigin: published ?? null, provenLocal: provenLocal ?? false,
      },
    };
    assert.equal(servedRootLandingIfBrowser(req, {
      send: (body) => { html = body; },
      setHeader: () => {},
    }, { ...options, env }), true);
    assert.ok(html.includes(`href="${origin}/">${origin}/</a>`));
    assert.ok(html.includes(note));
    assert.ok(!html.includes("taken from"));
  }
});

test("facts render labelled, and the console link is a link with an escaped URL", () => {
  const html = __testOnly.renderRootLanding({ ...options, consoleOrigin: "https://console.example/a&b" });
  assert.ok(html.includes('<dt>Operator console</dt><dd><code><a href="https://console.example/a&amp;b/">https://console.example/a&amp;b/</a></code></dd>'));
  assert.ok(html.includes("<dt>Role</dt>"));
});
