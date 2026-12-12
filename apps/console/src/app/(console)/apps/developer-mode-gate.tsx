"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import Link from "next/link";
import { DEVELOPER_MODE_HREF } from "../settings/developer-mode-target.ts";
import { useDevelopmentSources } from "../lib/early-features-context.tsx";

export function DeveloperModeGate({ children }: { children: ReactNode }) {
  const enabled = useDevelopmentSources();
  if (enabled) return children;
  return (
    <p className="rr-g-text-small text-muted-foreground">
      This page is for developers. Turn on <Link className="text-primary underline-offset-2 hover:underline" href={DEVELOPER_MODE_HREF}>Early features</Link> to open it.
    </p>
  );
}

export function DeveloperModeRequestLink() {
  const enabled = useDevelopmentSources();
  if (!enabled) return null;
  return <Link className="rr-g-text-body text-primary underline-offset-2 hover:underline" href="/apps/request">Developer request tool</Link>;
}

/** The way into the Grant packages page, which is for developers: nothing is drawn until Developer mode is on. */
export function DeveloperModePackagesLink() {
  const enabled = useDevelopmentSources();
  if (!enabled) return null;
  return <Link className="rr-g-text-body text-primary underline-offset-2 hover:underline" href="/apps/grant-packages">Packages</Link>;
}
