// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";
import * as hostedUi from "../reference-implementation/server/hosted-ui.ts";
import { canonicalConnectorKey } from "../reference-implementation/server/connector-key.ts";
import { encodeHostedMcpSelection, encodeHostedMcpStreamSelection, hostedMcpSourceKey } from "../reference-implementation/server/hosted-mcp-selection.ts";
import { renderHostedMcpSourceSelection } from "../reference-implementation/server/routes/as-consent-ui-helpers.ts";

/** Serve the production HTML and stylesheet with synthetic data and no network dependencies. */
export async function openHostedApprovalPicker(page: Page) {
	const connectorId = "https://registry.pdpp.dev/connectors/spotify";
	const html = await renderHostedMcpSourceSelection("owner_fixture", {
		client_id: "client_fixture",
		redirect_uri: "https://app.example/callback",
		response_type: "code",
		scope: "mcp",
	}, "fixture-csrf", "DataConnect", {
		canonicalConnectorKey,
		encodeHostedMcpSelection,
		encodeHostedMcpStreamSelection,
		hostedMcpSourceKey,
		getConnectorManifest: async () => ({
			connector_id: connectorId,
			display_name: "Spotify",
			streams: [{ name: "saved_tracks" }],
		}),
		isInternalConnectorId: () => false,
		listActiveBindingsForGrant: async () => Array.from({ length: 34 }, (_, index) => ({
			connectorInstanceId: `cin_approval_fixture_${index + 1}`,
		})),
		listRegisteredConnectorIds: async () => [connectorId],
		listStreamsWithRecords: async () => ["saved_tracks"],
		projectBindingForWire: (binding) => ({
			connection_id: binding.connectorInstanceId,
			display_name: `Test account ${binding.connectorInstanceId?.split("_").at(-1)}`,
		}),
	}, {
		...hostedUi,
		renderResultState: ({ tone, ...result }) => hostedUi.renderResultState({
			...result,
			tone: tone === "danger" || tone === "success" ? tone : "neutral",
		}),
	});
	const url = "http://approval.test/oauth/authorize";
	const cssUrl = new URL(hostedUi.HOSTED_UI_CSS_PATH, url).href;
	await page.route("**/*", (route) => {
		const requested = route.request().url();
		if (requested === url) return route.fulfill({ body: html, contentType: "text/html" });
		if (requested === cssUrl) return route.fulfill({ body: hostedUi.HOSTED_UI_CSS, contentType: "text/css" });
		return route.abort();
	});
	await page.goto(url);
}
