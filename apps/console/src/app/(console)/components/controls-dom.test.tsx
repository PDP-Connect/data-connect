// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act, createRef } from "react";

test("the existing Input and Select forward native props and refs", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const globals = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  let root: ReturnType<typeof import("react-dom/client").createRoot> | undefined;
  try {
    Object.assign(globalThis, globals);
    const { createRoot } = await import("react-dom/client");
    const { Input } = await import("@pdpp/operator-ui/ui/input");
    const { Select } = await import("../../../components/ui/select.tsx");
    const container = dom.window.document.querySelector("#root") as HTMLElement;
    const mounted = createRoot(container);
    root = mounted;
    const search = createRef<HTMLInputElement>();
    const plain = createRef<HTMLInputElement>();
    const select = createRef<HTMLSelectElement>();
    await act(async () =>
      mounted.render(
        <>
          <Input className="rr-s-filter__input" data-testid="a" name="q" ref={search} type="search" />
          <Input data-testid="b" ref={plain} />
          <Select data-testid="c" defaultValue="two" name="pick" ref={select}>
            <option value="one">One</option>
            <option value="two">Two</option>
          </Select>
        </>
      )
    );
    assert.equal(search.current, container.querySelector('[data-testid="a"]'));
    assert.ok(search.current?.classList.contains("rr-s-filter__input"));
    assert.equal(search.current?.name, "q");
    assert.equal(search.current?.type, "search");
    assert.equal(plain.current, container.querySelector('[data-testid="b"]'));
    assert.equal(plain.current?.type, "text");
    assert.ok(!plain.current?.classList.contains("rr-s-filter__input"));
    assert.equal(select.current, container.querySelector('[data-testid="c"]'));
    assert.equal(select.current?.value, "two");
    assert.equal(select.current?.name, "pick");
  } finally {
    try {
      const mounted = root;
      if (mounted) await act(async () => mounted.unmount());
    } finally {
      try {
        dom.window.close();
      } finally {
        for (const [key, descriptor] of descriptors) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    }
  }
});
