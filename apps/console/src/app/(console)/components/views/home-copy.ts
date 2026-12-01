// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const ADD_SOURCE_INTRO = "DataConnect keeps a copy of your own data on a computer you choose and shows how current it is.";

export const HOME_REVIEW = "Review";

export function homeOldestLine(when: string): string {
  return `oldest: ${when}`;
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
  return `last synced ${when}`;
}

export const HOME_RECORD_ROW_LIMIT = 6;
