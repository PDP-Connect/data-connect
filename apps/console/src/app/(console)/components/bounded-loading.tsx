// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { buttonClass } from "./button.tsx";

export const STILL_LOADING_DELAY_MS = 8_000;
export const BROWSER_OPENING_DELAY_MS = 60_000;

/** The document and stylesheet explain a stalled read even if its page bundles never load. */
export function BoundedLoading({ children, delayMs = STILL_LOADING_DELAY_MS, inline = false }: { children: ReactNode; delayMs?: number; inline?: boolean }) {
  const Frame = inline ? "span" : "div";
  const Message = inline ? "span" : "p";
  return (
    <Frame className="rr-g-bounded-loading" style={{ animationDelay: `${delayMs}ms` }}>
      <Frame className="rr-g-bounded-loading__pending">{children}</Frame>
      <Frame className="rr-g-bounded-loading__expired rr-g-buttons">
        <Message role="status">This page didn’t finish loading.</Message>
        <a className={buttonClass({ tone: "outlined" })} data-console-reload="" href="">Reload</a>
      </Frame>
    </Frame>
  );
}

// The plain link preserves the path and query on its own. The document can also reload
// with its fragment intact, even when no page bundle arrives (invitations carry theirs there).
const preserveReloadFragment = `
document.addEventListener("click", (event) => {
  if (!location.hash || event.defaultPrevented || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  if (event.target instanceof Element && event.target.closest("a[data-console-reload]")) {
    event.preventDefault();
    location.reload();
  }
});
`;

export function BoundedLoadingReloadScript() {
  return <script dangerouslySetInnerHTML={{ __html: preserveReloadFragment }} />;
}
