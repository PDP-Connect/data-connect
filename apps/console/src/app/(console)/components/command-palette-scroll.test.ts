// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act, createElement } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";

test("arrow navigation and Tab focus keep the last palette row in the scrolling list, and a typed ID opens its item", {
  timeout: 10000,
}, async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const globals = globalThis as Record<string, unknown>;
  const values = dom.window as unknown as Record<string, unknown>;
  for (const name of [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Element",
    "Node",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "React",
    "IS_REACT_ACT_ENVIRONMENT",
  ]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globals, name, {
      configurable: true,
      writable: true,
      value:
        name === "window"
          ? dom.window
          : name === "React"
            ? React
            : name === "IS_REACT_ACT_ENVIRONMENT"
              ? true
              : values[name],
    });
  }
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
  const calls: { element: HTMLElement; options: ScrollIntoViewOptions }[] = [];
  dom.window.HTMLElement.prototype.scrollIntoView = function (options) {
    calls.push({ element: this, options: options as ScrollIntoViewOptions });
  };
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    // The dialog's focus trap is covered by the primitive. Keep this test on
    // palette navigation rather than JSDOM's lack of viewport geometry.
    mock.module("@pdpp/brand-react/dialog", {
      namedExports: {
        IcDialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
          open ? children : null,
        IcDialogPortal: ({ children }: { children: React.ReactNode }) => children,
        IcDialogBackdrop: () => null,
        IcDialogPopup: ({ "aria-label": label, children, className }: React.ComponentProps<"div">) =>
          createElement("div", { "aria-label": label, className }, children),
      },
    });
    const { CommandPalette, CommandPaletteProvider, CommandPaletteTrigger } = await import(
      "@pdpp/operator-ui/components/command-palette"
    );
    const pushed: string[] = [];
    const router = {
      bfcacheId: "test",
      push: (href: string) => void pushed.push(href),
      replace() {},
      refresh() {},
      back() {},
      forward() {},
      prefetch() {},
      hmrRefresh() {},
    };
    await act(async () =>
      root.render(
        createElement(
          AppRouterContext.Provider,
          { value: router },
          createElement(
            CommandPaletteProvider,
            null,
            createElement(CommandPaletteTrigger),
            createElement<NonNullable<React.ComponentProps<typeof CommandPalette>>>(CommandPalette, {
              basePath: "",
              mode: "live",
            }),
          ),
        ),
      ),
    );
    await act(async () => dom.window.document.querySelector("button")!.click());
    const input = dom.window.document.querySelector<HTMLInputElement>(
      '[data-testid="command-palette-input"]',
    )!;
    const rows = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>('button[data-testid^="command-"]'),
    );
    assert.ok(rows.length > 10);
    for (let i = 1; i < rows.length; i++)
      await act(async () =>
        input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
      );
    assert.equal(calls.at(-1)?.element.dataset.testid, rows.at(-1)?.dataset.testid);
    assert.deepEqual(calls.at(-1)?.options, { block: "nearest" });
    const list = rows.at(-1)!.closest('[data-testid="command-palette-list"]');
    assert.ok(list?.classList.contains("overflow-y-auto"));
    assert.ok(list?.classList.contains("min-h-0"));
    calls.length = 0;
    const { default: userEvent } = await import("@testing-library/user-event");
    const user = userEvent.setup({ document: dom.window.document });
    await act(async () => input.focus());
    for (let index = 0; index < rows.length; index += 1) await act(async () => user.tab());
    assert.equal(calls.at(-1)?.element.dataset.testid, rows.at(-1)?.dataset.testid);
    assert.deepEqual(calls.at(-1)?.options, { block: "nearest" });
    // Ordinary words offer record search only; a sync, access or activity ID is opened by Enter.
    const idRow = () => dom.window.document.querySelector('[data-testid="command-palette-id-row"]');
    await act(async () => user.type(input, "coffee run_"));
    assert.equal(idRow(), null);
    await act(async () => user.clear(input));
    await act(async () => user.type(input, "run_4f2a"));
    assert.equal((idRow() as HTMLElement | null)?.dataset.active, "true");
    await act(async () => user.keyboard("{Enter}"));
    assert.deepEqual(pushed, ["/search?q=run_4f2a"]);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globals, name, descriptor);
      else delete globals[name];
    }
    dom.window.close();
    mock.restoreAll();
  }
});
