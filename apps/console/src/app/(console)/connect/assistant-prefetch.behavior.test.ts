// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const links: { href: string; prefetch?: boolean }[] = [];
mock.module("next/link", {
  defaultExport: (props: { href: string; prefetch?: boolean; children: React.ReactNode }) => {
    links.push({ href: props.href, prefetch: props.prefetch });
    return React.createElement("a", { href: props.href }, props.children);
  },
});
Object.assign(globalThis, { React });
const rows = import("./assistant-rows.tsx");
test("assistant setup choices wait for a click before requesting their page", async () => {
  const { AssistantRows } = await rows;
  renderToStaticMarkup(React.createElement(AssistantRows));
  const choices = links.filter((link) => link.href.startsWith("/connect-an-app?app="));
  assert.equal(choices.length, 4);
  for (const choice of choices) {
    assert.equal(choice.prefetch, false, choice.href);
  }
});
