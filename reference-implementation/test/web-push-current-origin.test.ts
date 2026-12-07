// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { mountRefWebPushConfig } from "../server/routes/web-push.ts";

type App = Parameters<typeof mountRefWebPushConfig>[0];
type Context = Parameters<typeof mountRefWebPushConfig>[1];

function getConfig(configuredWebBaseUrl: string | null) {
  let json: Record<string, unknown> | undefined;
  const requireOwnerSession = (() => undefined) as Context["requireOwnerSession"];
  const context = {
    configuredWebBaseUrl: () => configuredWebBaseUrl,
    requireOwnerSession,
    webPushConfig: { enabled: false },
  } as Context;
  const app = {
    get(path: string, auth: unknown, handler: (_request: unknown, response: unknown) => void) {
      assert.equal(path, "/_ref/web-push/config");
      assert.equal(auth, requireOwnerSession);
      handler({}, { json: (body: Record<string, unknown>) => { json = body; } });
      return app;
    },
  } as unknown as App;
  mountRefWebPushConfig(app, context);
  assert.ok(json);
  return json;
}

test("the owner-only config reports only a configured HTTPS origin", () => {
  assert.equal(getConfig("https://current.example/console").current_web_origin, "https://current.example");
  for (const config of [null, "http://localhost:3000", "https://example.com@different.example", "not a URL"]) {
    assert.equal(getConfig(config).current_web_origin, undefined);
  }
});
