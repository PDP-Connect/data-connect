"use server";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export async function readRunningSyncs(): Promise<string[] | null> {
  const { requireDashboardAccess } = await import("../lib/dashboard-access.ts");
  await requireDashboardAccess("/settings");
  try {
    const [{ loadHistorySources }, { currentRuns }] = await Promise.all([import("../history/load-sources.ts"), import("../syncs/current-runs.ts")]);
    const sources = await loadHistorySources(true);
    return (await currentRuns(sources)).map(run => run.name);
  } catch {
    return null;
  }
}
