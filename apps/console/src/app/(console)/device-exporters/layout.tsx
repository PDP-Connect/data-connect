// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { deviceSourcesAvailable } from "../lib/load-local-collector-support.ts";

export default async function CollectorLayout({ children }: { children: ReactNode }) {
  if (!(await deviceSourcesAvailable())) notFound();
  return children;
}
