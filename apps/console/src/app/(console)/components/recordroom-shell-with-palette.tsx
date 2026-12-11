"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * RecordroomShellWithPalette — drop-in replacement for `RecordroomShell` on
 * routes that live under the dashboard layout (and therefore inside
 * `DashboardPaletteProvider`).
 *
 * It wires the `onJump` prop to `CommandPaletteContext.toggle`, so the Jump
 * button in the shell header and the ⌘K / Ctrl+K shortcut both open (or
 * close) the command palette. Using `toggle` rather than `open` ensures the
 * shell's own ⌘K listener and the provider's listener don't fight — pressing
 * ⌘K once always toggles instead of opening-then-immediately-re-opening.
 *
 * Design invariants:
 *   - `@pdpp/brand-react` does NOT import console or operator-ui concerns —
 *     the dependency is one-way (console → brand-react). We bridge here in the
 *     console layer by reading the context and passing a plain callback down as
 *     `onJump`.
 */

import { RecordroomShell } from "@pdpp/brand-react";
import { NAV_DESTINATIONS } from "@pdpp/brand-react/navigation";
import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { useAskNavItems } from "./ask-nav.tsx";
import { useCommandPalette } from "./command-palette.tsx";
import { LiveStatusStrip } from "./live-provider.tsx";
import { OwnerAccountGate, OwnerAccountProvider, ShellAccountDrawerAction, ShellAccountFooter, ShellAccountHeader } from "./shell-account.tsx";

interface RecordroomShellWithPaletteProps {
  build?: string;
  children: ReactNode;
  /** An error or not-found page is drawn without waiting on the owner account read: it must always show. */
  gateOwnerAccount?: boolean;
  host?: string;
  showLiveStatus?: boolean;
}

export function RecordroomShellWithPalette({ build, children, gateOwnerAccount = true, showLiveStatus = true }: RecordroomShellWithPaletteProps) {
  const { toggle } = useCommandPalette();
  const extraNavItems = useAskNavItems();
  const router = useRouter();
  // The brand shell draws its menu destinations as plain anchors (it cannot
  // import the framework Link: the dependency is one-way, above), so a menu
  // press would load a whole new document and drop everything the loaded
  // app holds. The console owns routing, so route those presses here as
  // client-side route changes, exactly as a Link to the same address would.
  // Only the shell's own destinations are claimed: every other anchor (a
  // sign-in link, a reload, an external address) keeps its own behaviour,
  // as do modified presses that ask for a new tab or window.
  useEffect(() => {
    const destinations = new Set([
      ...NAV_DESTINATIONS.map((item) => item.href),
      ...(extraNavItems ?? []).map((item) => item.href),
    ]);
    function onClick(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement) || anchor.target || anchor.hasAttribute("download")) return;
      const url = new URL(anchor.href);
      if (url.origin !== window.location.origin || !destinations.has(url.pathname)) return;
      event.preventDefault();
      router.push(`${url.pathname}${url.search}${url.hash}`);
    }
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [extraNavItems, router]);
  return <OwnerAccountProvider>
    <RecordroomShell
      {...(extraNavItems ? { extraNavItems } : {})}
      build={build}
      footerSlot={<ShellAccountFooter />}
      mobileDrawerSlot={<ShellAccountDrawerAction />}
      mobileHeaderSlot={<ShellAccountHeader />}
      onJump={toggle}
    >
      {showLiveStatus ? <LiveStatusStrip /> : null}
      {gateOwnerAccount ? <OwnerAccountGate onRetry={() => window.location.reload()}>{children}</OwnerAccountGate> : children}
    </RecordroomShell>
  </OwnerAccountProvider>;
}
