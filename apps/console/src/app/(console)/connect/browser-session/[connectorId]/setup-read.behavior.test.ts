// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import type { BrowserConnectSupport } from "../../../lib/browser-connect-readiness.ts";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
class RefNotFoundError extends Error { readonly name = "RefNotFoundError"; }
let failure: Error | null = Object.assign(Error("offline"), { name: "ReferenceServerUnreachableError" });
let noSetup = false;
let support: BrowserConnectSupport = { blockedReason: null, browserBound: true, canAddAccount: true };
let received: { captureUnavailable: boolean; capture: { fields: { secret: boolean; defaultValue?: string }[] } | null };
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, { namedExports: { RefNotFoundError, getStaticSecretSetupIfAny: async () => { if (failure) throw failure; return noSetup ? null : {}; } } });
mock.module(new URL("../../../lib/load-browser-connect-support.ts", import.meta.url).href, { namedExports: { loadBrowserConnectSupport: async () => support } });
mock.module(new URL("../../../sources/add/service-context.ts", import.meta.url).href, { namedExports: { loadServiceContext: async () => ({ accounts: [], displayName: "Example" }) } });
mock.module(new URL("../../../lib/source-setup-form-contract.ts", import.meta.url).href, { namedExports: { browserSignInCapture: (setup: unknown) => setup ? { checkboxName: "capture", required: true, fields: [{ name: "key", secret: true }, { name: "name", secret: false }] } : null } });
mock.module(new URL("../../../sources/add/connect-bodies.tsx", import.meta.url).href, { namedExports: { SignInConnectBody: (props: typeof received) => { received = props; return null; } } });
mock.module(new URL("../../../sources/add/connect-parts.tsx", import.meta.url).href, { namedExports: { CannotBeAddedHere: ({ block }: { block: { message: string } }) => React.createElement("p", null, block.message) } });
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
test("browser setup distinguishes failed reads from absent capture and strips secret query defaults", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { default: Page } = await import("./page.tsx");
  const render = async () => renderToStaticMarkup(await Page({ params: Promise.resolve({ connectorId: "example" }), searchParams: Promise.resolve({ field_key: "inert-secret", field_name: "draft" }) }));
  await render(); assert.equal(received!.captureUnavailable, true);
  failure = new RefNotFoundError("absent");
  await render(); assert.equal(received!.captureUnavailable, false); assert.equal(received!.capture, null);
  failure = null;
  await render(); assert.equal(received!.captureUnavailable, false);
  assert.deepEqual(received!.capture!.fields.map(field => field.defaultValue), [undefined, "draft"]);
  // A browser-only connector (no saved-sign-in setup) opens with no capture and no "couldn't load" notice.
  noSetup = true;
  await render(); assert.equal(received!.captureUnavailable, false); assert.equal(received!.capture, null);
  noSetup = false;
  failure = Error("unexpected");
  await assert.rejects(render(), /unexpected/);
});

test("direct browser setup can show progress before the catalog establishes its setup type", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { default: Page } = await import("./page.tsx");
  const previousSupport = support;
  const previousFailure = failure;
  try {
    support = { blockedReason: "catalog_loading", browserBound: false, canAddAccount: false };
    failure = Error("credential setup must not be read while the catalog loads");
    const html = renderToStaticMarkup(await Page({
      params: Promise.resolve({ connectorId: "example" }),
      searchParams: Promise.resolve({}),
    }));
    assert.match(html, /Checking whether example can be added…/);
  } finally {
    support = previousSupport;
    failure = previousFailure;
  }
});
