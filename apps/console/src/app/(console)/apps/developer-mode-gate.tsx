"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import Link from "next/link";
import { ListPage } from "../components/page-kinds.tsx";
import { useDevelopmentSources } from "../lib/early-features-context.tsx";

/** The switch that opens developer pages, in Early features. */
export const DEVELOPER_SWITCH_LABEL = "Data sources still in development";
export const DEVELOPER_SWITCH_HREF = "/settings#early-feature-development-sources";

export function DeveloperModeGate({ children, title }: { children: ReactNode; title?: string }) {
  const enabled = useDevelopmentSources();
  if (enabled) return children;
  return (
    <ListPage title={title ?? "For developers"}>
      <p>This page is for developers. Turn on Early features to open it.</p>
      <p>The switch is “{DEVELOPER_SWITCH_LABEL}”.</p>
      {/* One link for everyone: a member's Early features is read-only and says only an admin can change it. */}
      <p><Link className="text-primary underline-offset-2 hover:underline" href={DEVELOPER_SWITCH_HREF}>Open Early features</Link></p>
    </ListPage>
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
