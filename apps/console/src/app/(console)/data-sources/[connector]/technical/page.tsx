// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readPersonLanguage, readPersonZone } from "../../../history/server-day.ts";
import type { StreamManifestEntry } from "@pdpp/display";
import { sourceRecordLabel } from "../../../lib/source-record-label.ts";
import { navTrail } from "../../../components/navigation-trail.ts";
import { TechnicalPage } from "../../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../../components/row.tsx";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import { SourcePackageDetails } from "../../../sources/[connector]/source-package-details.tsx";
import {
	loadConnectorPageModel,
	SourceTechnicalDetails,
} from "../../../sources/[connector]/source-page.tsx";

export const dynamic = "force-dynamic";

export default async function SourceTechnicalRoute({
	params,
	searchParams,
}: {
	params: Promise<{ connector: string }>;
	searchParams: Promise<{ demo?: string; error?: string; message?: string }>;
}) {
	const { connector } = await params;
	const sp = await searchParams;
	const model =
		process.env.NODE_ENV !== "production" && sp.demo
			? (await import("../../../sources/[connector]/source-page-practice.ts")).buildSourcePracticeModel(sp.demo) ?? (await import("../../../sources/[connector]/source-detail-demo-data.ts")).buildRecoveryDemoModel(
					16,
					true,
				)
			: await loadConnectorPageModel(decodeURIComponent(connector));
	return (
		<RecordroomShellWithPalette>
			<TechnicalPage
				intro="Where nothing has been measured, this page says “not measured”. It never guesses."
				title={`Technical details for ${model.displayName}`}
				trail={navTrail("/data-sources", { href: `/data-sources/${encodeURIComponent(model.connectionId)}`, label: model.displayName }, { href: `/data-sources/${encodeURIComponent(model.connectionId)}/technical`, label: "Technical details" })}
			>
				<RowGroup>
					<Row href="/data-sources/technical/history" name="Technical details for data sources" />
				</RowGroup>
				<RowGroup label="Kinds of records">
					{(model.manifest.streams as StreamManifestEntry[]).map((stream) => (
						<Row href={`/explore?connection=${encodeURIComponent(model.connectionId)}&stream=${encodeURIComponent(stream.name)}`} key={stream.name} name={sourceRecordLabel(stream.name, model.manifest.streams as StreamManifestEntry[])} />
					))}
				</RowGroup>
				{process.env.NODE_ENV !== "production" && sp.demo ? null : (
					<SourcePackageDetails connectorId={model.connectorId} language={await readPersonLanguage()} sourceName={model.displayName} zone={await readPersonZone()} />
				)}
        <SourceTechnicalDetails
					model={model}
					now={new Date().toISOString()}
					language={await readPersonLanguage()}
					zone={await readPersonZone()}
					dangerError={sp.error}
					dangerMessage={sp.message}
				/>
			</TechnicalPage>
		</RecordroomShellWithPalette>
	);
}
