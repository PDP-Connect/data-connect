// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

mock.module(new URL("./actions.ts", import.meta.url).href, { namedExports: { issueOwnerTokenAction: async () => {} } });
mock.module(new URL("./token-data.ts", import.meta.url).href, { namedExports: { loadTokenGroups: async () => [] } });
mock.module(new URL("./plain-token-list.tsx", import.meta.url).href, { namedExports: { PlainTokenList: () => null } });
mock.module(new URL("./create-token-row.tsx", import.meta.url).href, { namedExports: { CreateTokenRow: () => null } });
mock.module(new URL("../../lib/operator-bootstrap.ts", import.meta.url).href, { namedExports: { takeOwnerBootstrapFlow: () => null } });
mock.module(new URL("../../settings/admin-page-guard.ts", import.meta.url).href, { namedExports: { readIsInvitedPerson: async () => false } });
test("only recognized notices report a token or credential change", async () => {
  const { default: Page } = await import("../../server-checks/access-for-scripts-and-tools/page.tsx");
  for (const notice of ["unknown", "renamed", "revoked", "token_revoked"]) {
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ notice }) }));
    if (notice === "unknown") assert.doesNotMatch(html, /Token removed|Token renamed|Credential revoked/);
    if (notice === "renamed") assert.match(html, /Token renamed/);
    if (notice === "revoked") assert.match(html, /Credential revoked/);
    if (notice === "token_revoked") assert.match(html, /Other tokens on this credential still work/);
  }
});
