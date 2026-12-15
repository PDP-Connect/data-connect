// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { APP_TECHNICAL_DETAILS_INTRO } from "../../app-action-words.ts";
import { navTrail } from "../../../components/navigation-trail.ts";
import { TechnicalPage } from "../../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../../components/row.tsx";
import { TimelineDetailView } from "@pdpp/operator-ui/components/views/timeline-detail-view";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import Link from "next/link";
import { notFound } from "next/navigation";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import { getAsInternalUrl } from "../../../lib/owner-token.ts";
import { getGrantTimeline, listAppAccess } from "../../../lib/ref-client.ts";
import { groupGrantAccessByApp } from "../../app-access.ts";
export const dynamic = "force-dynamic";
export default async function AppTechnicalPage({
  params,
  searchParams,
}: {
  params: Promise<{ grantId: string }>;
  searchParams: Promise<{ cursor?: string; record?: string; demo?: string }>;
}) {
  const { grantId } = await params;
  const query = await searchParams;
  const practice = process.env.NODE_ENV !== "production" && Boolean(query.demo);
  const apps = practice
    ? (await import("../../app-practice.ts")).buildAppPractice(query.demo || "one").apps
    : groupGrantAccessByApp((await listAppAccess()).data);
  const app = apps.find((item) => item.grantIds.includes(decodeURIComponent(grantId)));
  if (!app) notFound();
  const related = app.presentationIdentity
    ? apps.filter((candidate) => candidate.presentationIdentity === app.presentationIdentity) : [app];
  const registrationIds = [...new Set(related.flatMap((candidate) => candidate.clientIds))];
  const selected = query.record && app.grantIds.includes(query.record) ? query.record : decodeURIComponent(grantId);
  const records = [
    {
      id: selected,
      envelope: practice
        ? { object: "timeline", event_count: 0, events: [], trace_id: null }
        : await getGrantTimeline(selected, { cursor: query.cursor }),
    },
  ];
  return (
    <RecordroomShellWithPalette>
      <TechnicalPage intro={APP_TECHNICAL_DETAILS_INTRO} title={`Technical details for ${app.name}`} trail={navTrail("/apps", { href: `/apps/${encodeURIComponent(grantId)}`, label: app.name }, { label: "Technical details" })}>
      {registrationIds.length > 0 ? (
        <RowGroup label="Registration IDs">
          {registrationIds.map((id) => <Row key={id} name="Registration ID" second={<code className="break-all">{id}</code>} />)}
        </RowGroup>
      ) : null}
      {app.grantIds.length > 1 ? (
        <RowGroup label="Other grants">
          {app.grantIds.filter((id) => id !== selected).map((id) => (
            <Row
              href={`/apps/${encodeURIComponent(grantId)}/technical?${new URLSearchParams({ record: id, ...(practice ? { demo: query.demo || "one" } : {}) })}`}
              key={id}
              name="Grant ID"
              second={<code className="break-all">{id}</code>}
            />
          ))}
        </RowGroup>
      ) : null}
      {records.map(({ id, envelope }) =>
        envelope ? (
          <TimelineDetailView
            key={id}
            beforeTimelineContent={
              <div className="flex flex-wrap gap-4">
                {app.sourceAccess
                  .flatMap((source) => (source.grant_ids.includes(id) ? source.package_ids : []))
                  .map((packageId) => (
                    <Link key={packageId} href={`/apps/grant-packages/${encodeURIComponent(packageId)}`}>
                      Parent access package → {packageId}
                    </Link>
                  ))}
                <Link href={`/webhooks?grant_id=${encodeURIComponent(id)}`}>Event subscriptions →</Link>
              </div>
            }
            cliCommand={`pdpp ref grant timeline ${id}`}
            count={`${envelope.events.length} events`}
            envelope={envelope}
            id={id}
            idLabel="Grant ID"
            loadMoreHref={
              envelope.truncated && envelope.next_cursor
                ? `/apps/${encodeURIComponent(grantId)}/technical?${new URLSearchParams({ record: id, cursor: envelope.next_cursor })}`
                : null
            }
            rawUrl={`${getAsInternalUrl()}/_ref/grants/${encodeURIComponent(id)}/timeline`}
            routes={dashboardRoutes}
            subject="grant"
          />
        ) : (
          <RowGroup key={id} label="Selected grant">
            <Row name="Grant ID" second={<code className="break-all">{id}</code>} />
          </RowGroup>
        )
      )}
      </TechnicalPage>
    </RecordroomShellWithPalette>
  );
}
