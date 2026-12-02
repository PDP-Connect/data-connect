// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import { unstable_rethrow, redirect } from "next/navigation";
import { ListPage } from "../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { DayCut } from "../history/day-cut-client.tsx";
import { historyDayCount, historyHref } from "../history/day-cut.ts";
import { LivePoller } from "../components/live-poller.tsx";
import { DailySyncsView } from "./daily-syncs-view.tsx";
import { loadEarlierSyncDays } from "./load-earlier-sync-days.tsx";
import { describeError } from "./current-runs.ts";
import { loadSyncHistory } from "./load-sync-history.ts";
export const dynamic = "force-dynamic";
export default async function RunsPage({ searchParams }: { searchParams: Promise<Record<string,string | undefined>> }) {
  const params = { ...await searchParams };
  if (params.demo === "problems") params.only_problems ??= "true";
  if (params.demo === "source") params.connection_id ??= "practice-source-0";
  if (params.peek) redirect(`/syncs/${encodeURIComponent(params.peek)}`);
  let model: Awaited<ReturnType<typeof loadSyncHistory>>;
  try { model = await loadSyncHistory(params); }
  catch (error) { unstable_rethrow(error); console.error(`sync history: could not load: ${describeError(error)}`); return <RecordroomShellWithPalette><ListPage title="Sync history"><p>Couldn’t load sync history. <Link href={historyHref("/syncs", params, {})}>Reload</Link></p></ListPage></RecordroomShellWithPalette>; }
  return <RecordroomShellWithPalette><DayCut /><LivePoller enabled={model.now.length > 0} /><DailySyncsView runs={model.runs} moreRuns={model.moreRuns} rows={model.history.mode === "days" ? model.history.data : []} sources={model.sources} current={model.now} offset={model.offset} days={historyDayCount(params.days)} firstDay={model.history.first_day} beforeDay={model.history.before_day} loadMore={loadEarlierSyncDays.bind(null,params)} params={params} demo={params.demo} /></RecordroomShellWithPalette>;
}
