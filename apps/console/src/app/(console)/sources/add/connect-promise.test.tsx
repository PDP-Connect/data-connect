// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FileConnectBody, KeyConnectBody, SignInConnectBody } from "./connect-bodies.tsx";

Object.assign(globalThis, { React });

const service = { accounts: [], connectorKey: "steam", icon: null, name: "Steam", tier: null };

function withHost<T>(host: "desktop" | "server", render: () => T): T {
  const before = process.env.PDPP_MANAGED_DESKTOP_HOST;
  if (host === "desktop") process.env.PDPP_MANAGED_DESKTOP_HOST = "1";
  else delete process.env.PDPP_MANAGED_DESKTOP_HOST;
  try {
    return render();
  } finally {
    if (before === undefined) delete process.env.PDPP_MANAGED_DESKTOP_HOST;
    else process.env.PDPP_MANAGED_DESKTOP_HOST = before;
  }
}

const bodies = {
  key: () => <KeyConnectBody action={() => undefined} blockers={[]} fields={[]} helpUrl="https://example.com/key" keyIsOptional={false} mode="new" service={service} storageReady />,
  signIn: () => <SignInConnectBody canConnect capture={null} service={service} />,
  file: () => <FileConnectBody form={<span />} instructions={{ links: [], steps: [] }} service={service} />,
};

for (const [kind, body] of Object.entries(bodies)) {
  test(`the ${kind} page says the copy lives on this computer on the desktop app`, () => {
    const html = withHost("desktop", () => renderToStaticMarkup(body()));
    assert.match(html, /This saves your Steam data on this computer\./);
    assert.doesNotMatch(html, /on your server/);
  });
  test(`the ${kind} page says the copy lives on the server when self-hosted`, () => {
    const html = withHost("server", () => renderToStaticMarkup(body()));
    assert.match(html, /This saves your Steam data on your server\./);
    assert.doesNotMatch(html, /on this computer/);
  });
}

test("a key page whose server cannot store keys shows no setting names in the main text", () => {
  const html = renderToStaticMarkup(
    <KeyConnectBody action={() => undefined} blockers={[{ key: "PDPP_CREDENTIAL_ENCRYPTION_KEY" }]} fields={[]} helpUrl={null} keyIsOptional={false} mode="new" service={service} storageReady={false} />,
  );
  const [main = "", fold = ""] = html.split("<details");
  assert.match(main, /This server is not set up to store sign-in keys yet\./);
  assert.doesNotMatch(main, /PDPP_CREDENTIAL_ENCRYPTION_KEY/);
  assert.match(fold, /PDPP_CREDENTIAL_ENCRYPTION_KEY/);
});
