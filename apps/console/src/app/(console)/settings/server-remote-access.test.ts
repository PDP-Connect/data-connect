// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ServerRemoteAccess } from "./server-remote-access.tsx";
Object.assign(globalThis, { React });
for (const address of [null, "https://maple.example.test", "http://127.0.0.1:18700"]) test(`server remote access has truthful configured-address state: ${!!address}`, () => {
  const html = renderToStaticMarkup(createElement(ServerRemoteAccess, { address }));
  assert.match(html, address ? /DataConnect is reached at/ : /Server setup guide/);
  if (address?.includes("127.0.0.1")) {
    assert.match(html, /http:\/\/127\.0\.0\.1:18700<\/span>\. This address works only on this computer\./);
    assert.match(html, /To reach DataConnect from another device, or to connect an assistant that runs on the internet, give this server an address the internet can reach\./);
    assert.match(html, /Server setup guide/);
  } else {
    assert.doesNotMatch(html, /This address works only on this computer/);
  }
  assert.doesNotMatch(html, /whoever runs this server/);
  assert.doesNotMatch(html, /Quit and reopen|host_runtime|<details|Code:/);
});
