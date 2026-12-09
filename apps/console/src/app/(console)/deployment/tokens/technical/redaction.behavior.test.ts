// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
mock.module(new URL("../../../lib/owner-token.ts", import.meta.url).href, { namedExports: { referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init), getReferencePublicOrigin: async () => "https://example.test" } });
mock.module(new URL("../../../settings/admin-page-guard.ts", import.meta.url).href, { namedExports: { requireAdminConsolePage: async () => {} } });
mock.module(new URL("../../../lib/operator-bootstrap.ts", import.meta.url).href, { namedExports: {
  takeOwnerBootstrapFlow: () => ({ flowId: "flow", clientId: "client", userCode: "USER_SENTINEL", deviceCode: "DEVICE_SENTINEL", token: "TOKEN_SENTINEL", lastError: "ERROR_SENTINEL", introspection: { active: true, access_token: "INTROSPECTION_SENTINEL" } }),
  buildOwnerBootstrapExamples: async (flow: { userCode: string; deviceCode: string; token: string }) => ({ approveCurl: flow.userCode, exchangeCurl: flow.deviceCode, introspectCurl: flow.token, introspectCli: flow.token }),
} });
test("technical token HTML redacts challenges, examples, errors and introspection secrets", async () => {
  const { default: Page } = await import("../../../server-checks/access-for-scripts-and-tools/technical/page.tsx");
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ flow: "flow", error: "QUERY_SENTINEL" }) }));
  assert.doesNotMatch(html, /USER_SENTINEL|DEVICE_SENTINEL|TOKEN_SENTINEL|ERROR_SENTINEL|INTROSPECTION_SENTINEL|QUERY_SENTINEL/);
  assert.match(html, /&lt;user-code&gt;/);
  assert.match(html, /&lt;device-code&gt;/);
  assert.match(html, /\/server-checks\/access-for-scripts-and-tools\/technical\?flow=flow/);
});
