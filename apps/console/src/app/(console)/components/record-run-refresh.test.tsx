// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { RecordRunOpenScope } from "./record-run-disclosure.tsx";
import { RecordRunRow } from "./record-row.tsx";
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
const now = Date.parse("2026-12-05T12:00:00Z");

test("opened record groups stay open through insertion, merging, and tail removal", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const old = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  const root = createRoot(document.getElementById("root")!);
  const render = async (groups: string[][]) => {
    await act(async () => root.render(<RecordRunOpenScope>{groups.map(members =>
      <RecordRunRow key={members[0]} memberIds={members} at="2026-12-05T10:00:00Z" connectorId="gmail" label={members.join(",")} language="en-US" now={now} source="Mail" zone={0}>{members.map(id => <p key={id}>{id}</p>)}</RecordRunRow>
    )}</RecordRunOpenScope>));
  };
  const runs = () => [...document.querySelectorAll<HTMLButtonElement>(".rr-g-run > button")];
  const open = (at: number) => runs()[at]!.getAttribute("aria-expanded") === "true" && !runs()[at]!.nextElementSibling!.hasAttribute("hidden");
  try {
    await render([["b","c"], ["e","f"]]);
    await act(async () => runs()[1]!.click());
    assert.equal(open(1), true);
    await render([["b","c"], ["d","e","f"]]);
    assert.equal(open(1), true, "new first member must not close an opened group");
    await render([["b","c","d","e","f"]]);
    assert.equal(open(0), true, "merged group retains either group's open state");
    await render([["b","c"]]);
    assert.equal(open(0), true, "removing the old tail must not close the group");
    await act(async () => runs()[0]!.click());
    await render([["a","b","c"]]);
    assert.equal(open(0), false, "explicitly closed stays closed");
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, old);
    dom.window.close();
  }
});
