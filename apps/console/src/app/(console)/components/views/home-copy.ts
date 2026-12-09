// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const ADD_SOURCE_INTRO =
	"DataConnect keeps a copy of your own data on a computer you choose.";

/** The same step for someone invited to a server another person runs: they did not choose the computer. */
export const INVITED_ADD_SOURCE_INTRO = "DataConnect keeps a copy of your own data on this server.";

export const HOME_REVIEW = "Review";

export function homeOldestLine(when: string): string {
  return `Oldest: ${when}`;
}

export function homeMoreNeeds(count: number): string {
	return `${count.toLocaleString("en-US")} more data source${count === 1 ? " needs" : "s need"} you`;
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
): string {
	return `and ${partial ? "at least " : ""}${count.toLocaleString("en-US")} more${name ? ` from ${name}` : ""}`;
}

/** The one quiet line for needs that began more than a week ago; they stay listed on the Data sources page. */
export function homeWaitingLongLine(sources: number, requests: number): string {
	const counts = [
		sources
			? `${sources.toLocaleString("en-US")} data source${sources === 1 ? "" : "s"}`
			: "",
		requests
			? `${requests.toLocaleString("en-US")} request${requests === 1 ? "" : "s"}`
			: "",
	].filter(Boolean);
	return `${counts.join(" and ")} ${sources + requests === 1 ? "has" : "have"} been waiting more than a week`;
}

/** What the newest app read said: "ChatGPT read your Slack 34 minutes ago." */
export function homeAppReadLine(app: string, sources: readonly string[], when: string): string {
	const what = sources.length === 0 ? "your data" : sources.length <= 2 ? `your ${sources.join(" and ")}` : `${sources.length.toLocaleString("en-US")} of your data sources`;
	return `${app} read ${what} ${when}.`;
}

/** Explore displays an exact count up to this limit. */
export const NEW_RECORDS_COUNT_CAP = 1000;

/** The small "N new" badge: the exact number, or "1,000+" past the cap. */
export function newRecordsBadge(count: number): string {
	return count > NEW_RECORDS_COUNT_CAP ? `${NEW_RECORDS_COUNT_CAP.toLocaleString("en-US")}+` : count.toLocaleString("en-US");
}

/** Home reads one small page. When more rows may exist, only the record floor is known. */
export function homeRecordsTodayLine(records: number, sources: number, partial: boolean): string {
	const count = `${records.toLocaleString("en-US")} new record${records === 1 ? "" : "s"}`;
	if (partial) return `At least ${count} today.`;
	return `${count} today from ${sources.toLocaleString("en-US")} data source${sources === 1 ? "" : "s"}.`;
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

export const HOME_RECORD_ROW_LIMIT = 6;

/** The Home summary could not be read and none is on screen. */
export const HOME_SUMMARY_NOT_LOADED = "Couldn’t load the Home summary.";
/** A refresh failed while the summary it replaces is still on screen: that summary is not lost, only out of date. */
export const HOME_SUMMARY_NOT_UPDATED = "Couldn’t update this.";
