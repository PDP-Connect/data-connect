// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { listOwnerIssuedClients } from "../../lib/ref-client.ts";
import { formatAppLastRead, pendingApprovalAppName } from "../app-access.ts";
import { notFound, unstable_rethrow } from "next/navigation";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { loadApps } from "../load-apps.ts";
import { DayCut } from "../../history/day-cut-client.tsx";
import { loadRecentReading } from "./load-recent-reading.ts";
import { earlierAppRegistrations, earlierConnectionWords } from "../app-presentation.ts";
import { AppPage } from "./app-page.tsx";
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
  const earlier = earlierAppRegistrations(app, apps).map((registration) => {
    const connection = registration.connections?.length === 1 ? registration.connections[0] : undefined;
    const clientId = registration.clientIds.length === 1 && connection?.inForce
      && registration.clientIds[0] === connection.clientId ? connection.clientId : null;
    return {
      rowId: registration.hrefId,
      // The loaded redirect and verified origin belong to the app, not the address of this DataConnect.
      words: earlierConnectionWords({ connectedAt: connection?.since ?? null, lastRead: registration.lastRead },
        (at) => formatAppLastRead(at, loaded.now)),
      clientId,
    };
  });
  return <RecordroomShellWithPalette>
    <DayCut />
    <AppPage app={app} demo={demo} earlier={earlier} hasSeparateAccess={hasSeparateAccess} recent={recent} />
  </RecordroomShellWithPalette>;
}
