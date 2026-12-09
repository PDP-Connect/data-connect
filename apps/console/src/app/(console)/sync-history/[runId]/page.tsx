// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { notFound } from "next/navigation";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { DayCut } from "../../history/day-cut-client.tsx";
import { flowPreviewState } from "../../connect/flow-preview.ts";
import { practiceEnabled } from "../../history/practice.ts";
import { RunDetailPoller } from "../../syncs/[runId]/run-detail-poller.tsx";
import RunTechnicalPage from "../../syncs/[runId]/technical-page.tsx";
import { loadOneSync } from "../../syncs/[runId]/load-one-sync.ts";
import { OneSyncView } from "../../syncs/[runId]/one-sync-view.tsx";
export const dynamic = "force-dynamic";
export default async function RunDetailPage({ params, searchParams }: { params: Promise<{ runId: string }>; searchParams: Promise<Record<string,string | undefined>> }) {
  const query = await searchParams;
  if (flowPreviewState("details",query)) return <RunTechnicalPage params={params} searchParams={Promise.resolve(query)} />;
  const { runId } = await params;
  const { model,offset,zone,language,now } = await loadOneSync(decodeURIComponent(runId),query);
  if (!model) notFound();
  const practice = practiceEnabled(query.demo);
  return (
    <RecordroomShellWithPalette>
      <DayCut />
      <RunDetailPoller enabled={!practice && (model.outcome === "syncing" || model.outcome === "needs_you")} readAt={now}>
        <OneSyncView model={model} offset={offset} zone={zone} language={language} now={now} practice={practice} />
      </RunDetailPoller>
    </RecordroomShellWithPalette>
  );
}
