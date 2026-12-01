// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const ADD_SOURCE_INTRO = "DataConnect keeps a copy of your own data on a computer you choose and shows how current it is.";

export type HomeNeedKind = "waiting" | "sign_in" | "install" | "stopped" | "collector";

export const HOME_REVIEW = "Review";

const GROUP_SENTENCE: Record<HomeNeedKind, string> = {
  waiting: "are waiting for you to finish a step",
  sign_in: "need a new sign-in",
  install: "need installing again",
  stopped: "stopped syncing",
  collector: "have records they could not send",
};

export function homeNeedGroupLine(kind: HomeNeedKind, count: number, knownStopped: boolean): string {
  const sentence = kind === "stopped" && !knownStopped ? "need a sync checked" : GROUP_SENTENCE[kind];
  return `${count.toLocaleString("en-US")} data sources ${sentence}.`;
}

export function homeOldestLine(when: string): string {
  return `Oldest: ${when}`;
}

export function homeMoreNeeds(count: number): string {
  return `${count.toLocaleString("en-US")} more data source${count === 1 ? " needs" : "s need"} you`;
}

export function homeAllApps(count: number | null): string {
  return count === null ? "All apps" : `All ${count.toLocaleString("en-US")} apps`;
}

export function homeMoreRecords(count: number, name: string, partial: boolean): string {
  return `and ${partial ? "at least " : ""}${count.toLocaleString("en-US")} more from ${name}`;
}

export function homeNeedsTitle(sources: number, requests: number): string {
  const counts = [
    sources ? `${sources.toLocaleString("en-US")} data source${sources === 1 ? "" : "s"}` : "",
    requests ? `${requests.toLocaleString("en-US")} request${requests === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return `${counts.join(" and ")} ${sources + requests === 1 ? "needs" : "need"} you`;
}

export function homeLastSyncedLine(when: string): string {
  return `Last synced ${when}`;
}

export function homeSourcesSummary(total: number, syncedToday: number | null): string {
  const sources = `${total.toLocaleString("en-US")} data source${total === 1 ? "" : "s"}`;
  return syncedToday ? `${sources} · ${syncedToday.toLocaleString("en-US")} synced today` : sources;
}

export function homeFullAccessLine(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "script or tool" : "scripts or tools"} can read everything`;
}

/** "Slack, GitHub and 3 more": services only, never an account name. */
export function homeServiceNames(services: readonly string[], others: number): string {
  const more = others > 0 ? `${others.toLocaleString("en-US")} more` : null;
  const list = more ? [...services, more] : [...services];
  if (list.length <= 1) return list[0] ?? "";
  return `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

export const HOME_RECORD_ROW_LIMIT = 6;
