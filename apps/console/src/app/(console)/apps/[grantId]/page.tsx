// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { listOwnerIssuedClients } from "../../lib/ref-client.ts";
import { formatAppLastRead, pendingApprovalAppName } from "../app-access.ts";
import { notFound, unstable_rethrow } from "next/navigation";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { loadApps } from "../load-apps.ts";
import { DayCut } from "../../history/day-cut-client.tsx";
import { loadRecentReading } from "./load-recent-reading.ts";
import { Row, RowGroup } from "../../components/row.tsx";
import { presentAppRegistrations } from "../app-presentation.ts";
import { AppPage } from "./app-page.tsx";
import { readPersonDateSettings } from "../../history/server-day.ts";
export const dynamic = "force-dynamic";
export default async function AppDetailPage({ params, searchParams }: { params: Promise<{ grantId: string }>; searchParams: Promise<{ demo?: string }> }) {
  const { grantId } = await params;
  const query = await searchParams;
  const demo = process.env.NODE_ENV !== "production" ? query.demo : undefined;
  const [loaded, keyPage] = await Promise.all([
    loadApps(demo),
    demo ? null : listOwnerIssuedClients().catch((error) => { unstable_rethrow(error); return null; }),
  ]);
  const { apps } = loaded;
  const app = apps.find((item) => item.grantIds.includes(decodeURIComponent(grantId)) || item.hrefId === decodeURIComponent(grantId));
  if (!app) notFound();
  const hasSeparateAccess = keyPage?.data.some((key) => key.active_token_count > 0 && pendingApprovalAppName(key.client_name, "Unnamed app") === app.name);
  const recent = await loadRecentReading(app,demo,"readingHistory" in loaded ? loaded.readingHistory : undefined);
  const identity = app.presentationIdentity;
  const [presentation] = identity ? presentAppRegistrations(apps.filter((row) => row.presentationIdentity === identity)) : [];
  const earlier = presentation?.hrefId === app.hrefId ? presentation.earlier : [];
  const person = await readPersonDateSettings();
  return <RecordroomShellWithPalette>
    <DayCut />
    <AppPage app={app} demo={demo} hasSeparateAccess={hasSeparateAccess} recent={recent} />
    {earlier.length ? <RowGroup label="Earlier connections">{earlier.map((row) =>
      <Row key={row.hrefId} href={`/apps/${encodeURIComponent(row.hrefId)}${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`} name={row.lastRead ? `Last used ${formatAppLastRead(row.lastRead, loaded.now, person)}` : "Never used"} second="Review this connection’s access" />
    )}</RowGroup> : null}
  </RecordroomShellWithPalette>;
}
