// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act, createRef } from "react";

test("TextInput and SelectInput forward refs and native props to the DOM; an explicit class replaces the search class", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const { TextInput } = await import("./text-input.tsx");
  const { SelectInput } = await import("./select-input.tsx");
  const container = dom.window.document.querySelector("#root") as HTMLElement;
  const root = createRoot(container);
  const search = createRef<HTMLInputElement>();
  const custom = createRef<HTMLInputElement>();
  const select = createRef<HTMLSelectElement>();
  try {
    await act(async () =>
      root.render(
        <>
          <TextInput data-testid="a" name="q" ref={search} type="search" />
          <TextInput className="mine" data-testid="b" ref={custom} type="search" />
          <SelectInput data-testid="c" defaultValue="two" name="pick" ref={select}>
            <option value="one">One</option>
            <option value="two">Two</option>
          </SelectInput>
        </>
      )
    );
    assert.equal(search.current, container.querySelector('[data-testid="a"]'));
    assert.equal(search.current?.className, "rr-s-filter__input");
    assert.equal(search.current?.name, "q");
    assert.equal(custom.current, container.querySelector('[data-testid="b"]'));
    assert.equal(custom.current?.className, "mine");
    assert.equal(select.current, container.querySelector('[data-testid="c"]'));
    assert.equal(select.current?.value, "two");
    assert.equal(select.current?.name, "pick");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
