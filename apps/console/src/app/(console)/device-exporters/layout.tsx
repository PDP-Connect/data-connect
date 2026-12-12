// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { readEarlyFeatures } from "../lib/ref-client.ts";

export default async function CollectorLayout({ children }: { children: ReactNode }) {
  if (!(await readEarlyFeatures())?.deviceSources) notFound();
  return children;
}
