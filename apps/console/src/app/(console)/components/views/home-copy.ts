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
  return `oldest: ${when}`;
}

export function homeMoreNeeds(count: number): string {
  return `${count.toLocaleString("en-US")} more data source${count === 1 ? " needs" : "s need"} you`;
}

export function homeAllApps(count: number | null): string {
  return count === null ? "All apps" : `All ${count.toLocaleString("en-US")} apps`;
}

export function homeNewRecords(count: number, partial: boolean): string {
  return `${partial ? "At least " : ""}${count.toLocaleString("en-US")} new record${count === 1 ? "" : "s"}`;
}

export function homeMoreNames(count: number): string {
  return `${count.toLocaleString("en-US")} more`;
}
