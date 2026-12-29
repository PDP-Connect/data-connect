// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which data sources still in development this installation offers, with the switch for them on: those whose required
 * bindings it provides. The bindings are judged by the plan a sync's start makes, so a source offered here is not one
 * the start would refuse.
 */

import { normalizeBindingDeclarations, planBindingPlacement } from "../../runtime/binding-declarations.ts";
import { inContainer } from "../../runtime/scheduler-readiness.ts";
import { createEarlyFeatureStore } from "../early-feature-store.ts";

interface Release {
  readonly bindings?: Readonly<Record<string, unknown>>;
  readonly setup_modality?: string | null;
  readonly tier?: string;
}

/**
 * Whether this installation provides every binding the release requires. A container does not hold the person's files,
 * so there a required filesystem is provided only by an upload. A binding the runtime does not know is not provided.
 */
export function installationSupplies(release: Release): boolean {
  try {
    const instances = normalizeBindingDeclarations(release.bindings ?? {});
    planBindingPlacement(instances);
    return (
      !(inContainer() && release.setup_modality !== "manual_or_upload") ||
      !instances.some((instance) => instance.kind === "filesystem" && instance.required)
    );
  } catch {
    return false;
  }
}

/** Reads the switch once; the answer marks each release this installation offers because of it. */
export async function developmentOffer(): Promise<(release: Release) => boolean> {
  // A switch that cannot be read offers nothing.
  const on = await createEarlyFeatureStore().read().then((flags) => flags.developmentSources, () => false);
  return (release) => on && release.tier === "development" && installationSupplies(release);
}
