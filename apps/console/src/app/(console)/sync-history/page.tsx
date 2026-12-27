// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { productPageNames } from "@pdpp/display/product-words";
import { unstable_rethrow, redirect } from "next/navigation";
import { ListPage } from "../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { historyDayCount } from "../history/day-cut.ts";
import { LastGoodHistory } from "./last-good-history.tsx";
import { DailySyncsView } from "../syncs/daily-syncs-view.tsx";
import { loadEarlierSyncDays } from "../syncs/load-earlier-sync-days.tsx";
import { loadSyncHistory } from "../syncs/load-sync-history.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
export const dynamic = "force-dynamic";
export const metadata = { title: productPageNames.syncHistory };
export default async function RunsPage({ searchParams }: { searchParams: Promise<Record<string,string | undefined>> }) {
  const params = { ...await searchParams };
  if (params.demo === "problems") params.only_problems ??= "true";
  if (params.demo === "source") params.connection_id ??= "practice-source-0";
  if (params.peek) redirect(`/sync-history/${encodeURIComponent(params.peek)}`);
  const fallback = <ListPage title="Sync history"><p>Couldn’t load sync history. <TryAgain /></p></ListPage>;
  const key = JSON.stringify(params);
  let model: Awaited<ReturnType<typeof loadSyncHistory>>;
  try { model = await loadSyncHistory(params); }
  catch (error) {
    unstable_rethrow(error);
    // Only confirmed server read failures qualify. Unknown errors and
    // denied/not-found reads must not keep earlier data visible.
    const status = error && typeof error === "object" && "status" in error ? error.status : null;
    const transient = error instanceof Error && error.name === "RefRequestError" && typeof status === "number" && status >= 500 && status < 600;
    return <RecordroomShellWithPalette><LastGoodHistory key={key} read={null} transient={transient} fallback={fallback} /></RecordroomShellWithPalette>;
  }
  return <RecordroomShellWithPalette><LastGoodHistory key={key} transient={false} fallback={fallback} read={{ active: model.now.length > 0, content: <DailySyncsView runs={model.runs} moreRuns={model.moreRuns} rows={model.history.mode === "days" ? model.history.data : []} sources={model.sources} current={model.now} nowUnread={model.nowUnread} offset={model.offset} zone={model.zone} now={model.dateNow} language={model.language} days={historyDayCount(params.days)} firstDay={model.history.first_day} beforeDay={model.history.before_day} loadMore={loadEarlierSyncDays.bind(null,params)} params={params} demo={params.demo} /> }} /></RecordroomShellWithPalette>;
}
