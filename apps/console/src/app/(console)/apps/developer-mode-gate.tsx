"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { DEVELOPER_MODE_HREF } from "../settings/developer-mode-target.ts";
import { getDeveloperModeServerSnapshot, getDeveloperModeSnapshot, subscribeToDeveloperMode } from "../lib/source-setup-development.ts";

function useDeveloperMode(): boolean {
  return useSyncExternalStore(subscribeToDeveloperMode, getDeveloperModeSnapshot, getDeveloperModeServerSnapshot);
}

export function DeveloperModeGate({ children }: { children: ReactNode }) {
  const enabled = useDeveloperMode();
  if (enabled) return children;
  return (
    <p className="rr-g-text-small text-muted-foreground">
      This page is for developers. Turn on <Link className="text-primary underline-offset-2 hover:underline" href={DEVELOPER_MODE_HREF}>Developer mode</Link> to open it.
    </p>
  );
}

export function DeveloperModeRequestLink() {
  const enabled = useDeveloperMode();
  if (!enabled) return null;
  return <Link className="rr-g-text-body text-primary underline-offset-2 hover:underline" href="/apps/request">Developer request tool</Link>;
}

/** The way into the Grant packages page, which is for developers: nothing is drawn until Developer mode is on. */
export function DeveloperModePackagesLink() {
  const enabled = useDeveloperMode();
  if (!enabled) return null;
  return <Link className="rr-g-text-body text-primary underline-offset-2 hover:underline" href="/apps/grant-packages">Packages</Link>;
}
