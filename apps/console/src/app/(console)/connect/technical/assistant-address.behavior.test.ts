// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

let origin = "";
mock.module("server-only", { namedExports: {} });
mock.module("../actions.ts", {
  namedExports: { createCimdClientIdentityAction() {}, deleteCimdClientIdentityAction() {} },
});
mock.module("../../components/recordroom-shell-with-palette.tsx", {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
});
mock.module("../../lib/owner-token.ts", {
  namedExports: {
    getReferencePublicOrigin: async () => origin,
    ReferenceServerUnreachableError: class extends Error {},
  },
});
mock.module("../../lib/ref-client.ts", {
  namedExports: {
    listAppAccess: async () => ({ data: [] }),
    listCimdClientDocuments: async () => ({ data: [] }),
  },
});
mock.module("../../grants/load-source-names.ts", {
  namedExports: { loadSourceNames: async () => new Map() },
});

test("technical details distinguish same-computer and network-only assistant addresses", async () => {
  Object.assign(globalThis, { React });
  const { default: ConnectTechnicalPage } = await import("./page.tsx");
  for (const [base, expected] of [
    ["http://127.0.0.1:17982", /only on this computer/],
    ["http://[::1]:17982", /only on this computer/],
    ["http://192.168.50.10:17982", /only on this network/],
  ] as const) {
    origin = base;
    const html = renderToStaticMarkup(await ConnectTechnicalPage({ searchParams: Promise.resolve({}) }));
    assert.match(html, expected, base);
  }
  origin = "https://data.example.test";
  const html = renderToStaticMarkup(await ConnectTechnicalPage({ searchParams: Promise.resolve({}) }));
  assert.doesNotMatch(html, /only on this (computer|network)/);
});
