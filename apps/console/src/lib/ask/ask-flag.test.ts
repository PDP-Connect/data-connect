// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

let flags = { chat: false, developmentSources: false, deviceSources: false, claudeDesktop: false };
mock.module(new URL("../../app/(console)/lib/ref-client.ts", import.meta.url).href, {
  namedExports: { readEarlyFeatures: async () => flags },
});
test("the persisted Chat flag governs the actual page gate and endpoint wrapper", async () => {
  const { isAskEnabled, whenAskEnabled } = await import("./ask-flag.ts");
  const { default: AskLayout } = await import("../../app/(console)/chat/layout.tsx");
  let ran = 0;
  const handler = whenAskEnabled<[Request]>(() => {
    ran += 1;
    return new Response("ok");
  });
  const request = new Request("http://console.test/api/chat/mcp");
  assert.equal(await isAskEnabled(), false);
  assert.equal((await handler(request)).status, 404);
  assert.equal(ran, 0);
  await assert.rejects(AskLayout({ children: "page" }), (e: unknown) =>
    (e as { digest?: string }).digest === "NEXT_HTTP_ERROR_FALLBACK;404");
  flags = { ...flags, chat: true };
  assert.equal(await isAskEnabled(), true);
  assert.equal(await (await handler(request)).text(), "ok");
  assert.equal(ran, 1);
  assert.equal(await AskLayout({ children: "page" }), "page");
  assert.equal(await isAskEnabled(async () => null), false);
});
