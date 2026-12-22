// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { notFound } from "next/navigation";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { loadApps } from "../load-apps.ts";
import { DayCut } from "../../history/day-cut-client.tsx";
import { loadRecentReading } from "./load-recent-reading.ts";
import { readPersonDateSettings } from "../../history/server-day.ts";
import { type AppEnding, grantDeletionLine, grantDeletionReceiptLines, projectAppConnections } from "../app-presentation.ts";
import { listAppAccess } from "../../lib/ref-client.ts";
import { personDate, personDateTime } from "../../history/day-cut.ts";
import { AppPage } from "./app-page.tsx";
import { FullAccessControls } from "../full-access-controls.tsx";
import { fullAccessDetailId, groupFullAccess, loadFullAccess } from "../full-access.ts";
import { ThingPage } from "../../components/page-kinds.tsx";
import { navTrail } from "../../components/navigation-trail.ts";
import { TryAgain } from "../../components/try-again.tsx";
import { CAN_READ_EVERYTHING, FULL_ACCESS_UNKNOWN } from "../app-access-words.ts";
export const dynamic = "force-dynamic";
export default async function AppDetailPage({ params, searchParams }: { params: Promise<{ grantId: string }>; searchParams: Promise<{ demo?: string }> }) {
  const { grantId } = await params;
  const query = await searchParams;
  const demo = process.env.NODE_ENV !== "production" ? query.demo : undefined;
  const [loaded, full, { language, zone }] = await Promise.all([
    loadApps(demo),
    loadFullAccess(demo),
    readPersonDateSettings(),
  ]);
  const { apps } = loaded;
  const { rows } = groupFullAccess(full.apps, apps);
  const fullOnlyClient = full.apps.find((entry) => fullAccessDetailId(entry.id) === grantId);
  const fullOnly = fullOnlyClient && rows.find((row) => row.tokens.some((token) =>
    fullOnlyClient.tokens.some((original) => original.id === token.id)));
  if (fullOnly) {
    return <RecordroomShellWithPalette>
      <ThingPage state={CAN_READ_EVERYTHING} title={fullOnly.name} trail={navTrail("/apps", { label: fullOnly.name })}>
        {full.incomplete ? <p role="alert">{FULL_ACCESS_UNKNOWN} <TryAgain /></p> : null}
        <FullAccessControls name={fullOnly.name} returnToList tokens={fullOnly.tokens} />
      </ThingPage>
    </RecordroomShellWithPalette>;
  }
  const id = decodeURIComponent(grantId);
  const app = apps.find((item) => item.grantIds.includes(id) || item.hrefId === id);
  if (!app && full.incomplete && id.startsWith(fullAccessDetailId(""))) {
    return <RecordroomShellWithPalette>
      <ThingPage title="App access" trail={navTrail("/apps", { label: "App access" })}>
        <p role="alert">{FULL_ACCESS_UNKNOWN} <TryAgain /></p>
      </ThingPage>
    </RecordroomShellWithPalette>;
  }
  if (!app) notFound();
  const related = app.presentationIdentity
    ? apps.filter((item) => item.presentationIdentity === app.presentationIdentity)
    : [app];
  const approvalIds = new Set(related.map((item) => item.hrefId));
  const fullAccess = rows.find((row) => row.approvalId && approvalIds.has(row.approvalId)) ??
    rows.find((row) => related.some((item) => item.clientIds.includes(row.id)));
  const recent = await loadRecentReading(app,demo,"readingHistory" in loaded ? loaded.readingHistory : undefined);
  const deletionByGrant = new Map<string, readonly string[]>();
  let deletionStatusUnavailable = false;
  const endings: AppEnding[] = [];
  if (!demo) {
    const ids = new Set(related.flatMap(item => item.grantIds));
    const clients = [...new Set(related.flatMap(item => item.clientIds))];
    if (ids.size && clients.length) {
      const page = await listAppAccess(undefined, { include: "endings", client_id: clients }).catch(() => {
        deletionStatusUnavailable = true;
        return null;
      });
      for (const item of page?.data ?? []) {
        for (const [grantId, lifecycle] of Object.entries(item.lifecycle_by_grant ?? {})) {
          if (!ids.has(grantId)) continue;
          const stage = grantDeletionLine({ lifecycle }, value => personDate(value, zone, language, loaded.now));
          const receipt = grantDeletionReceiptLines({ lifecycle }, value => personDateTime(value, zone, language, loaded.now));
          if (stage || receipt.length) deletionByGrant.set(grantId, [...(stage ? [stage] : []), ...receipt]);
          if (app.grantIds.includes(grantId) && lifecycle?.ended_at) {
            endings.push({
              at: lifecycle.ended_at,
              cause: lifecycle.read_state === "expired" ? "expired" : lifecycle.ended_by ?? null,
              deletionAsked: Boolean(lifecycle.erasure) || lifecycle.disposition === "delete",
              disposition: lifecycle.disposition ?? null,
            });
          }
        }
      }
    }
  }
  const connectionRows = projectAppConnections(app, apps, { demo, zone, language, now: loaded.now, deletionByGrant });
  return <RecordroomShellWithPalette>
    <DayCut />
    <AppPage app={app} demo={demo} deletionStatusUnavailable={deletionStatusUnavailable} endings={endings} connectionRows={connectionRows} fullAccess={fullAccess ? <FullAccessControls name={app.name} tokens={fullAccess.tokens} /> : undefined} fullAccessUnknown={full.incomplete} recent={recent} />
  </RecordroomShellWithPalette>;
}
