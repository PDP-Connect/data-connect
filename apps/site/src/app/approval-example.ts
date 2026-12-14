// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The approval page of the "You hold the keys" picture, as the app builds it. The authorization server's own builder
// (buildHostedMcpConsentChallengeModel) and the console's own presentation step (withConsentStreamPresentation) make the
// page's model from two inputs only: the practice person's approval (the `slice` moment, read by sliceView) and the shipped
// manifest of the source it names. Nothing the page says, no label, sentence, field or count, is written in the site.
// Runs at build time only.

import path from "node:path";
import { pathToFileURL } from "node:url";
import { approvalHeadline, approvalHeadlineName } from "@pdpp/display";
import type * as Key from "../../../../reference-implementation/server/connector-key.ts";
import type * as Selection from "../../../../reference-implementation/server/hosted-mcp-selection.ts";
import type * as HostedUi from "../../../../reference-implementation/server/hosted-ui.ts";
import type * as Helpers from "../../../../reference-implementation/server/routes/as-consent-ui-helpers.ts";
import { withConsentStreamPresentation } from "../../../console/src/components/consent-screen/consent-stream-presentation.ts";
import type { ConsentScreenModel } from "../../../console/src/components/consent-screen/consent-screen-model.ts";
import { sliceView } from "./moments.ts";
import { type Manifest, shippedManifest } from "./sam-rows.ts";

/**
 * The server's own files, loaded by Node as they are (it reads TypeScript), not bundled with the page: they reach the server's database,
 * its schema checks and its font files through `import.meta`, which the page's bundler cannot rewrite. The builder uses none of them here.
 */
const SERVER = path.join(process.cwd(), "../../reference-implementation/server");
const load = <T>(file: string): Promise<T> => import(/* webpackIgnore: true */ pathToFileURL(path.join(SERVER, file)).href) as Promise<T>;

/** The model the app's approval page gets for the practice person's approval: who asks, and the source it names. */
export async function approvalExampleModel(manifestOf: (connector: string) => Manifest = shippedManifest): Promise<ConsentScreenModel> {
  const [{ canonicalConnectorKey }, { encodeHostedMcpSelection, encodeHostedMcpStreamSelection, hostedMcpSourceKey }, ui, { buildHostedMcpConsentChallengeModel }] = await Promise.all([
    load<typeof Key>("connector-key.ts"),
    load<typeof Selection>("hosted-mcp-selection.ts"),
    load<typeof HostedUi>("hosted-ui.ts"),
    load<typeof Helpers>("routes/as-consent-ui-helpers.ts"),
  ]);
  // The server's drawing helpers its builder takes; the model reads none of the markup they make.
  const UI = {
    escapeHtml: ui.escapeHtml,
    renderActionRow: ui.renderActionRow,
    renderHostedDocument: ({ body }: { body: string }) => body,
    renderKeyValueList: ui.renderKeyValueList,
    renderPageIntro: ({ title }: { title: string }) => ui.escapeHtml(title),
    renderResultState: ui.renderResultState,
    renderSurface: ({ children }: { children: string }) => children,
  } as unknown as Helpers.ConsentUiRenderer;
  const slice = sliceView();
  const manifests = slice.sources.map((source) => manifestOf(source.connectorId));
  const byId = new Map(manifests.map((manifest) => [manifest.connector_id, manifest]));
  // What the practice person's account holds: one connection of each source the approval names.
  const caps = {
    canonicalConnectorKey,
    encodeHostedMcpSelection,
    encodeHostedMcpStreamSelection,
    getConnectorManifest: async (connectorId: string) => byId.get(connectorId) ?? null,
    hostedMcpSourceKey,
    isInternalConnectorId: () => false,
    listActiveBindingsForGrant: async ({ connectorId }: { connectorId: string }) => [{ connectorInstanceId: `${connectorId}#practice` }],
    listKnownEmptyStreams: async () => [],
    listRegisteredConnectorIds: async () => [...byId.keys()],
    projectBindingForWire: (binding: { connectorInstanceId?: string }) => ({ connection_id: binding.connectorInstanceId ?? null, display_name: null }),
  } as unknown as Helpers.ConsentPickerCapabilities;
  const model = await buildHostedMcpConsentChallengeModel(
    "example",
    "owner_local",
    caps,
    UI,
    { client_display: { name: slice.app }, client_id: slice.app, registration_mode: "pre_registered_public" } as never,
    null,
  );
  return withConsentStreamPresentation(model as ConsentScreenModel, manifests as never);
}

/**
 * The page's headline, in the words the app's component gives it (it names the app only when the server vouches for it; the
 * component's own composition is private, so it is repeated here from the same two functions, and the test draws the page to hold them together).
 */
export function approvalExampleHeadline(model: ConsentScreenModel): string {
  const { client } = model;
  const name = approvalHeadlineName({ name: client.nameNotice ? null : client.name, setUpOnServer: client.trust === "verified", verifiedHost: client.trust === "domain" ? client.domain : null, checked: true });
  return approvalHeadline(name, model.sources.map((source) => source.name));
}
