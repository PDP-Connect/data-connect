// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { pinnedLocalCollectorManifest } from "./local-collector-profiles.ts";

/**
 * A manifest's own `capabilities.record_identity.generation`: an integer a connector's author changes when the
 * connector names its records differently. Absent or malformed is 0. This server knows nothing else about it.
 */
export function declaredRecordIdentityGeneration(manifest: unknown): number {
	const capabilities = (manifest as { capabilities?: unknown } | null)
		?.capabilities;
	const identity = (
		capabilities as { record_identity?: unknown } | null | undefined
	)?.record_identity;
	const generation = (identity as { generation?: unknown } | null | undefined)
		?.generation;
	return typeof generation === "number" &&
		Number.isInteger(generation) &&
		generation >= 0
		? generation
		: 0;
}

/**
 * The numbering a connector's new records get. A connector the local collector runs on the owner's device names them
 * as its pinned release does, whatever package or manifest this server holds; any other as `manifest` declares.
 */
export function recordIdentityGenerationInUse(connectorId: string, manifest: unknown): number {
	return declaredRecordIdentityGeneration(pinnedLocalCollectorManifest(connectorId) ?? manifest);
}
