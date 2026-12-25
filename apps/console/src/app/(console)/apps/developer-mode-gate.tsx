"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import Link from "next/link";
import { ListPage } from "../components/page-kinds.tsx";
import { DEVELOPMENT_SOURCES_SWITCH } from "../lib/early-feature-flags.ts";
import { useDevelopmentSources } from "../lib/early-features-context.tsx";

/** The switch that opens developer pages, in Early features. */
export const DEVELOPER_SWITCH_LABEL = DEVELOPMENT_SOURCES_SWITCH.label;
export const DEVELOPER_SWITCH_HREF = `/settings#${DEVELOPMENT_SOURCES_SWITCH.id}`;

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

/** Draw the tools and their separating rule only when the links are available. */
export function DeveloperModeAccessTools() {
  const enabled = useDevelopmentSources();
  if (!enabled) return null;
  return (
    <nav aria-label="Developer tools" className="rr-g-developer-tools">
      <Link className="rr-g-text-body text-primary underline-offset-2 hover:underline" href="/apps/grant-packages">Packages</Link>
      <Link className="rr-g-text-body text-primary underline-offset-2 hover:underline" href="/apps/request">Test an access request</Link>
    </nav>
  );
}
