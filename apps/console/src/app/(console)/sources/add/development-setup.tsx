"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { type ReactNode, useEffect } from "react";
import { useDeveloperMode } from "./use-developer-mode.ts";

export function DevelopmentSetup({ children, refusal }: { children: ReactNode; refusal: ReactNode }) {
  return useDeveloperMode() ? children : refusal;
}

/** A development-only route may already be ready before the browser reads its local setting. */
export function OpenDevelopmentSetup({ href }: { href: string }) {
  const router = useRouter();
  useEffect(() => router.replace(href), [href, router]);
  return null;
}
