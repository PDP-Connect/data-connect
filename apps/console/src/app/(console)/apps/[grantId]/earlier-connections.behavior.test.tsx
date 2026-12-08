// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { earlierAppRegistrations, earlierConnectionWords, verifiedPresentationIdentity } from "../app-presentation.ts";
import { EarlierConnections } from "./earlier-connections.tsx";

const connectedAt = "2026-11-12T12:00:00Z";
const lastRead = "2026-12-05T12:00:00Z";
const format = (value: string) => value === connectedAt ? "Nov 12" : "Dec 5";

test("earlier address and a recorded use", () => {
  assert.equal(earlierConnectionWords({ earlierServerAddress: true, connectedAt, lastRead }, format),
    "Registered for this server's earlier address · last used Dec 5");
});
test("earlier address without a use", () => {
  assert.equal(earlierConnectionWords({ earlierServerAddress: true, connectedAt, lastRead: null }, format),
    "Registered for this server's earlier address · never used");
});
test("earlier connection with a known date", () => {
  assert.equal(earlierConnectionWords({ connectedAt, lastRead }, format),
    "Connected earlier, on Nov 12 · last used Dec 5");
});
test("earlier connection when no date is known", () => {
  assert.equal(earlierConnectionWords({ connectedAt: null, lastRead }, format),
    "Connected earlier · last used Dec 5");
});

test("the earlier registration renders an exact-connection control without an id in the row", () => {
  const identity = verifiedPresentationIdentity("https://reader.example", "Library reader", false);
  const current = { hrefId: "opaque-current-id", state: "reading" as const, sources: ["Library"], lastRead, presentationIdentity: identity };
  const old = { ...current, hrefId: "opaque-earlier-id", lastRead: connectedAt };
  const [earlier] = earlierAppRegistrations(current, [current, old]);
  assert.ok(earlier);
  const text = renderToStaticMarkup(createElement(EarlierConnections, {
    rows: [{
      key: earlier.hrefId,
      words: earlierConnectionWords({ connectedAt: null, lastRead: earlier.lastRead }, format),
      action: createElement("button", { type: "button" }, "Remove connection"),
    }],
  }));
  assert.match(text, /Earlier connections/);
  assert.match(text, /Connected earlier · last used Nov 12/);
  assert.match(text, /<button[^>]*>Remove connection<\/button>/);
  assert.doesNotMatch(text, /opaque-earlier-id|opaque-current-id/);
});
