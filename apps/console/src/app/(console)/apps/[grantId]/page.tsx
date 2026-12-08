// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { listOwnerIssuedClients } from "../../lib/ref-client.ts";
import { pendingApprovalAppName } from "../app-access.ts";
import { notFound, unstable_rethrow } from "next/navigation";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { loadApps } from "../load-apps.ts";
import { DayCut } from "../../history/day-cut-client.tsx";
import { loadRecentReading } from "./load-recent-reading.ts";
import { readPersonDateSettings } from "../../history/server-day.ts";
import { earlierAppRegistrations, earlierConnectionHref, earlierConnectionTechnicalHref, earlierConnectionWords, earlierRemovalClientId, earlierRemovalGrantIds } from "../app-presentation.ts";
import { AppPage } from "./app-page.tsx";
export const dynamic = "force-dynamic";
export default async function AppDetailPage({ params, searchParams }: { params: Promise<{ grantId: string }>; searchParams: Promise<{ demo?: string }> }) {
  const { grantId } = await params;
  const query = await searchParams;
  const demo = process.env.NODE_ENV !== "production" ? query.demo : undefined;
  const [loaded, keyPage, { language, zone }] = await Promise.all([
    loadApps(demo),
    demo ? null : listOwnerIssuedClients().catch((error) => { unstable_rethrow(error); return null; }),
    readPersonDateSettings(),
  ]);
  const { apps } = loaded;
  const app = apps.find((item) => item.grantIds.includes(decodeURIComponent(grantId)) || item.hrefId === decodeURIComponent(grantId));
  if (!app) notFound();
  const hasSeparateAccess = keyPage?.data.some((key) => key.active_token_count > 0 && pendingApprovalAppName(key.client_name, "Unnamed app") === app.name);
  const recent = await loadRecentReading(app,demo,"readingHistory" in loaded ? loaded.readingHistory : undefined);
  const primarySinces = (app.connections ?? []).map((connection) => connection.since).filter((since): since is string => Number.isFinite(Date.parse(since ?? "")));
  const primaryConnectedAt = primarySinces.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
  const earlier = earlierAppRegistrations(app, apps).map((registration) => {
    const connection = registration.connections?.length === 1 ? registration.connections[0] : undefined;
    return {
      rowId: registration.hrefId,
      href: earlierConnectionHref(registration.hrefId, demo),
      technicalHref: earlierConnectionTechnicalHref(registration.hrefId, demo),
      words: earlierConnectionWords({ connectedAt: connection?.since ?? null, lastRead: registration.lastRead, primaryConnectedAt },
        zone, language, loaded.now),
      clientId: earlierRemovalClientId(registration),
      grantIds: earlierRemovalGrantIds(registration),
    };
  });
  return <RecordroomShellWithPalette>
    <DayCut />
    <AppPage app={app} demo={demo} earlier={earlier} hasSeparateAccess={hasSeparateAccess} recent={recent} />
  </RecordroomShellWithPalette>;
}
