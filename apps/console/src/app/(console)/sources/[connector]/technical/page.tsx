// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../../components/navigation-trail.ts";
import { TechnicalPage } from "../../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../../components/row.tsx";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import {
	loadConnectorPageModel,
	SourceTechnicalDetails,
} from "../source-page.tsx";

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
			? (await import("../source-page-practice.ts")).buildSourcePracticeModel(sp.demo) ?? (await import("../source-detail-demo-data.ts")).buildRecoveryDemoModel(
					16,
					true,
				)
			: await loadConnectorPageModel(decodeURIComponent(connector));
	return (
		<RecordroomShellWithPalette>
			<TechnicalPage
				intro="Ids, logs and measurements for whoever is helping you with a problem."
				title={`Technical details for ${model.displayName}`}
				trail={navTrail("/sources", { href: `/sources/${encodeURIComponent(model.connectionId)}`, label: model.displayName }, { href: `/sources/${encodeURIComponent(model.connectionId)}/technical`, label: "Technical details" })}
			>
				<RowGroup>
					<Row href="/sources/technical/history" name="Data sources technical overview" />
				</RowGroup>
				<RowGroup label="Kinds with no declared place">
          {(model.manifest.streams as Array<{name: string; display?: {feed_role?: string}}>).filter(stream => !stream.display?.feed_role).map(stream => <Row key={stream.name} name={stream.name} href={`/explore?connection=${encodeURIComponent(model.connectionId)}&stream=${encodeURIComponent(stream.name)}`} />)}
        </RowGroup>
        <SourceTechnicalDetails
					model={model}
					now={new Date().toISOString()}
					dangerError={sp.error}
					dangerMessage={sp.message}
				/>
			</TechnicalPage>
		</RecordroomShellWithPalette>
	);
}
