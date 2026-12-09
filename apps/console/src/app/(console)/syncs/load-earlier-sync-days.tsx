// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use server";
import { loadSyncHistory } from "./load-sync-history.ts";
import { HistoryRuns } from "./history-runs.tsx";
export async function loadEarlierSyncDays(params: Record<string,string | undefined>, before: string) {
  const model=await loadSyncHistory({...params,before});
  return {content:<HistoryRuns rows={model.runs} more={model.moreRuns} sources={model.sources} offset={model.offset} zone={model.zone} now={model.dateNow} language={model.language} demo={params.demo} />,next:model.history.before_day ?? null,firstDay:model.history.data.length ? model.history.first_day : null};
}
