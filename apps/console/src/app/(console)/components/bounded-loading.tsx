// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { buttonClass } from "./button.tsx";
import { STILL_LOADING_DELAY_MS } from "./loading-deadline.ts";

export { STILL_LOADING_DELAY_MS };
export const BROWSER_OPENING_DELAY_MS = 60_000;

/** The document explains a stalled read even if its page bundles never load. */
export function BoundedLoading({ children, delayMs = STILL_LOADING_DELAY_MS, inline = false }: { children: ReactNode; delayMs?: number; inline?: boolean }) {
  const Frame = inline ? "span" : "div";
  const Message = inline ? "span" : "p";
  return (
    <Frame className="rr-g-bounded-loading" data-loading-deadline={delayMs} suppressHydrationWarning>
      <Frame className="rr-g-bounded-loading__pending">{children}</Frame>
      <Frame className="rr-g-bounded-loading__expired rr-g-buttons">
        <Message role="status">This page didn’t finish loading.</Message>
        <a className={buttonClass({ tone: "outlined" })} data-console-reload="" href="">Reload</a>
      </Frame>
    </Frame>
  );
}

// This script arrives with the document. It starts the same clock for streamed HTML and
// client navigation without waiting for hydration or opting out of reduced-motion rules.
const loadingClock = `
(() => {
  const selector = "[data-loading-deadline]";
  const armed = new WeakSet();
  function start(loading) {
    if (armed.has(loading)) return;
    armed.add(loading);
    setTimeout(() => {
      if (loading.isConnected) loading.dataset.loadingExpired = "";
    }, Number(loading.dataset.loadingDeadline));
  }
  new MutationObserver((changes) => {
    for (const change of changes) {
      for (const node of change.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(selector)) start(node);
        node.querySelectorAll(selector).forEach(start);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  document.documentElement.dataset.loadingClock = "";

  // A document reload keeps an invitation's fragment, before the invite reads and clears it.
  document.addEventListener("click", (event) => {
    if (!location.hash || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.target instanceof Element && event.target.closest("a[data-console-reload]")) {
      event.preventDefault();
      location.reload();
    }
  });
})();
`;

export function BoundedLoadingScript() {
  return <script dangerouslySetInnerHTML={{ __html: loadingClock }} />;
}
