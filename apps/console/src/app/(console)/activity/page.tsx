import { productPageNames } from "@pdpp/display/product-words";
import { unstable_rethrow } from "next/navigation";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { ListPage } from "../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { DayCut } from "../history/day-cut-client.tsx";
import { groupAppHistory } from "../history/history-apps.ts";
import { ActivityView } from "./activity-view.tsx";
import { loadEarlierActivity } from "./load-earlier-activity.tsx";
import { activityPageDays } from "./activity-page-days.ts";
import { loadActivity } from "./load-activity.ts";
import { loadSignInHelpActivity } from "../settings/sign-in-help/sign-in-help-data.ts";
import { SignInHelpActivity } from "../settings/sign-in-help/sign-in-help-activity.tsx";
export const dynamic = "force-dynamic";
export const metadata = { title: productPageNames.activity };
export default async function TracesPage({ searchParams }: { searchParams: Promise<Record<string,string | undefined>> }) {
  const params = { ...await searchParams };
  if (params.demo === "changes") params.only_access ??= "true";
  if (params.demo === "app") params.app ??= "practice-access-0";
  let model: Awaited<ReturnType<typeof loadActivity>>;
  const signInHelp = params.demo ? Promise.resolve([]) : loadSignInHelpActivity();
  try { model = await loadActivity(params); }
  catch (error) { unstable_rethrow(error); return <RecordroomShellWithPalette><ListPage title="Activity"><p>Activity couldn’t load. <a href="/activity">Try again</a>.</p></ListPage></RecordroomShellWithPalette>; }
  return <RecordroomShellWithPalette><DayCut /><ActivityView rows={model.history.mode === "days" ? groupAppHistory(model.history.data,model.apps) : []} changes={model.history.mode === "days" ? model.history.changes : []} looks={model.history.mode === "days" ? model.history.looks : []} apps={model.apps} sources={model.sources} removals={model.removals} removalsTruncated={model.removalsTruncated} offset={model.offset} language={model.language} zone={model.zone} now={model.now} days={activityPageDays(params)} firstDay={model.history.first_day} beforeDay={model.history.before_day} loadMore={loadEarlierActivity.bind(null,params)} params={params} demo={params.demo} signInHelp={<SignInHelpActivity events={await signInHelp} zone={model.zone} language={model.language} now={model.now} />} /></RecordroomShellWithPalette>;
}
