// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { NOT_FULLY_UP_TO_DATE } from "../../lib/source-status-words.ts";
import { formatCount } from "@pdpp/display/plain-words";

export const ADD_SOURCE_INTRO =
	"DataConnect keeps a copy of your own data on a computer you choose.";

/** The same step for someone invited to a server another person runs: they did not choose the computer. */
export const INVITED_ADD_SOURCE_INTRO = "DataConnect keeps a copy of your own data on this server.";

export const HOME_REVIEW = "Review";

/** A group's one date. Its sources stopped at different times and some never synced, so it says whose date it is. */
export function homeOldestSyncLine(when: string): string {
  return `Oldest last sync: ${when}`;
}

export function homeMoreNeeds(count: number, language = "en-US"): string {
	return `${formatCount(count, language)} more data source${count === 1 ? " needs" : "s need"} you`;
}

export function homeAllApps(count: number | null): string {
	return count === null
		? "All apps"
		: `All ${count.toLocaleString("en-US")} apps`;
}

export function homeMoreRecords(
	count: number,
	name: string | null,
	partial: boolean,
	language = "en-US",
): string {
	return `and ${partial ? "at least " : ""}${formatCount(count, language)} more${name ? ` from ${name}` : ""}`;
}

/** The one quiet line for needs that began more than a week ago; they stay listed on the Data sources page. */
export function homeWaitingLongLine(sources: number, requests: number, language = "en-US"): string {
	const counts = [
		sources
			? `${formatCount(sources, language)} data source${sources === 1 ? "" : "s"}`
			: "",
		requests
			? `${formatCount(requests, language)} request${requests === 1 ? "" : "s"}`
			: "",
	].filter(Boolean);
	return `${counts.join(" and ")} ${sources + requests === 1 ? "has" : "have"} been waiting more than a week`;
}

/** What the newest app read said: "ChatGPT read your Slack 34 minutes ago." */
export function homeAppReadLine(app: string, sources: readonly string[], when: string, language = "en-US"): string {
	const what = sources.length === 0 ? "your data" : sources.length <= 2 ? `your ${sources.join(" and ")}` : `${formatCount(sources.length, language)} of your data sources`;
	return `${app} read ${what} ${when}.`;
}

/** Explore displays an exact count up to this limit. */
export const NEW_RECORDS_COUNT_CAP = 1000;

/** The small "N new" badge: the exact number, or "1,000+" past the cap. */
export function newRecordsBadge(count: number): string {
	return count > NEW_RECORDS_COUNT_CAP ? `${NEW_RECORDS_COUNT_CAP.toLocaleString("en-US")}+` : count.toLocaleString("en-US");
}

/** Home reads one small page. When more rows may exist, only the record floor is known. */
export function homeRecordsTodayLine(records: number, sources: number, partial: boolean, language = "en-US"): string {
	const count = `${formatCount(records, language)} new record${records === 1 ? "" : "s"}`;
	if (partial) return `At least ${count} today.`;
	if (sources === 1) return `${count} today.`;
	return `${count} today from ${formatCount(sources, language)} data sources.`;
}

export function homeLastSyncedLine(when: string): string {
  return `Last synced ${when}`;
}

export function homeSourcesSummary(total: number, syncedToday: number | null, language = "en-US", behind = 0): string {
  return [
    `${formatCount(total, language)} data source${total === 1 ? "" : "s"}`,
    syncedToday ? `${formatCount(syncedToday, language)} synced today` : null,
    behind > 0 ? `${formatCount(behind, language)} ${NOT_FULLY_UP_TO_DATE.toLowerCase()}` : null,
  ].filter(Boolean).join(" · ");
}

export function homeFullAccessLine(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "script or tool has" : "scripts or tools have"} full access`;
}

export const HOME_RECORD_ROW_LIMIT = 6;

/** The summary read failed while Home can still show its other sections. */
export const HOME_SUMMARY_NOT_UPDATED = "Couldn’t update this page.";
