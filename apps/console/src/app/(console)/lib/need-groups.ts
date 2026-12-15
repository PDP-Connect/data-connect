// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatCount, joinList } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";

/**
 * How data sources that need the person are grouped, for Home's "Needs you" and the Data
 * sources list: one line per kind of action, with a count and the first names. One place, so the
 * two pages cannot group the same data sources differently.
 */

import type { RefConnectorSummary } from "./ref-client.ts";
import type { SourceStatusWords } from "./source-status-words.ts";

export const INSTALL_NEED_LINK = "?need=install#older-source-needs";

export type NeedKind = "waiting" | "sign_in" | "install" | "stopped" | "collector";

/** The order the lines run in: a step to finish first, then sign in, install, stopped, collector. */
export const NEED_ORDER = ["waiting", "sign_in", "install", "stopped", "collector"] as const satisfies readonly NeedKind[];

const GROUP_SENTENCE: Record<NeedKind, string> = {
  waiting: "are waiting for you to finish a step",
  sign_in: "need a new sign-in",
  install: "need installing again",
  stopped: "stopped syncing",
  collector: "couldn’t copy records from your devices",
};

export function needGroupLine(kind: NeedKind, count: number, knownStopped: boolean): string {
  const sentence = kind === "stopped" && !knownStopped ? "need a sync checked" : GROUP_SENTENCE[kind];
  return `${formatCount(count, DEFAULT_LANGUAGE)} data sources ${sentence}.`;
}

/** The names a group shows, then "N more", as parts: a data source's name (so a page can link it) or the words between. */
export type NeedGroupNamePart = { name: string } | { text: string };

const NAME_MARK = "\u0001";

export function needGroupNameSegments(names: readonly string[], limit = 3): NeedGroupNamePart[] {
  const shown = names.slice(0, limit).map((_, index) => `${NAME_MARK}${index}${NAME_MARK}`);
  if (names.length > limit) {
    shown.push(`${formatCount(names.length - limit, DEFAULT_LANGUAGE)} more`);
  }
  // joinList places the commas and the "and"; the marks stand in for names until the line is split back into parts.
  return joinList(shown, DEFAULT_LANGUAGE).split(NAME_MARK).flatMap((piece, index): NeedGroupNamePart[] => {
    if (index % 2 === 1) return [{ name: names[Number(piece)] ?? "" }];
    return piece ? [{ text: piece }] : [];
  });
}

/** The first names that fit the summary, then "N more". */
export function needGroupNames(names: readonly string[], limit = 3): string {
  return needGroupNameSegments(names, limit).map((part) => ("name" in part ? part.name : part.text)).join("");
}

/** What the person must do is named by the owner step the server asks for, if any. */
export function sourceActionSurface(source: RefConnectorSummary): string | null {
  return source.rendered_verdict?.required_actions.find((action) => action.audience === "owner")?.surface?.kind ?? null;
}

export function needKind({ actionSurface, source, status }: {
  actionSurface: string | null;
  source: RefConnectorSummary;
  status: SourceStatusWords;
}): NeedKind {
  if (status.action?.kind === "install") {
    return "install";
  }
  if (source.source_kind === "local_device" || actionSurface === "local_device") {
    return "collector";
  }
  if (status.row === 2 || status.row === 9 || actionSurface === "provider_interaction") {
    return "waiting";
  }
  if (status.action?.kind === "repair_sign_in" || ["browser_session", "stored_credential"].includes(actionSurface ?? "")) {
    return "sign_in";
  }
  return "stopped";
}

/** True when every data source in the group last stopped on a run that failed (so "stopped" is known, not guessed). */
export function groupKnownStopped(sources: readonly RefConnectorSummary[]): boolean {
  return sources.every((source) => source.last_run?.status === "failed");
}
