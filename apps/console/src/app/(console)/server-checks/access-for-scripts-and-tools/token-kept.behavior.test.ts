// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A new token is shown once: the page takes it out of the one-time store as it draws it. A read that fails on the
// way must fail before that, or the person sees an error and the token they just made is gone for good. This runs
// the real one-time store (lib/operator-bootstrap.ts); only the role read, the token list and the page frame are
// stand-ins.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OWNER_SESSION_COOKIE_NAME } from "pdpp-reference-implementation/owner-session-constants";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
const SESSION = "a-synthetic-session";
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: (name: string) => (name === OWNER_SESSION_COOKIE_NAME ? { value: SESSION } : undefined) }),
    headers: async () => new Headers(),
  },
});
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../deployment/tokens/actions.ts", import.meta.url).href, { namedExports: { issueOwnerTokenAction: async () => {} } });
mock.module(new URL("../../deployment/tokens/token-data.ts", import.meta.url).href, { namedExports: { loadTokenGroups: async () => [] } });
mock.module(new URL("../../deployment/tokens/plain-token-list.tsx", import.meta.url).href, { namedExports: { PlainTokenList: () => null } });
mock.module(new URL("../../deployment/tokens/create-token-row.tsx", import.meta.url).href, { namedExports: { CreateTokenRow: () => null } });
let roleReadFails = 0;
mock.module(new URL("../../settings/admin-page-guard.ts", import.meta.url).href, {
  namedExports: {
    readIsInvitedPerson: async () => {
      if (roleReadFails > 0) {
        roleReadFails -= 1;
        throw new Error("role unavailable");
      }
      return false;
    },
  },
});

const TOKEN = "pdpp_owner_a-synthetic-token-shown-once";

function seedIssuedFlow(flowId: string) {
  const ownerKey = createHash("sha256").update(`${OWNER_SESSION_COOKIE_NAME}=${SESSION}`).digest("hex");
  const flow = {
    approvalUpdatedAt: null,
    clientId: "pdpp-web-dashboard",
    deviceCode: "device",
    expiresAt: null,
    flowId,
    lastError: null,
    startedAt: new Date().toISOString(),
    token: TOKEN,
    tokenResponse: null,
  };
  const state = globalThis as typeof globalThis & { __pdppOwnerBootstrapFlows?: Map<string, Map<string, unknown>> };
  state.__pdppOwnerBootstrapFlows ??= new Map();
  state.__pdppOwnerBootstrapFlows.set(ownerKey, new Map([[flowId, { ownerKey, flow }]]));
}

test("a role read that fails once leaves the new token in place, so trying again still shows it", async () => {
  const { default: Page } = await import("./page.tsx");
  const draw = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ flow: "flow-1" }) }));
  seedIssuedFlow("flow-1");

  roleReadFails = 1;
  await assert.rejects(draw(), /role unavailable/, "the failed read is the error page");
  assert.match(await draw(), new RegExp(TOKEN), "trying again shows the token");
  assert.doesNotMatch(await draw(), new RegExp(TOKEN), "and once shown, it is not shown again");
});
