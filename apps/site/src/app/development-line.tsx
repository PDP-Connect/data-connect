"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which of the services an example uses a person cannot add yet: under each card of the opening, and under the app's pictures. By the catalog the
// page was built with, then by a newer one when the browser has it. Nothing when all of them are offered.

import { useSyncExternalStore } from "react";
import { IN_DEVELOPMENT } from "./catalog.ts";
import { listOf } from "./sentences.ts";
import { type BuiltService, inDevelopment, liveServices, noLiveServices, subscribeLiveServices } from "./stage-live.ts";

export function DevelopmentLine({ className, services }: { readonly className?: string; readonly services: readonly (BuiltService & { readonly name: string })[] }) {
  const newer = useSyncExternalStore(subscribeLiveServices, liveServices, noLiveServices);
  const names = services.filter((service) => inDevelopment(service, newer)).map((service) => service.name);
  if (names.length === 0) return null;
  return (
    <p className={className}>
      {listOf(names)} {names.length === 1 ? "is" : "are"} {IN_DEVELOPMENT}.
    </p>
  );
}
