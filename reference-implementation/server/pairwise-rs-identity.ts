// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
	type PairwiseInstanceBinding,
	type ValidatedPairwiseInstanceBindings,
	validatePairwiseInstanceBindings,
} from "./pairwise-identity.ts";

type IdentityError = Error & { code: string; param?: string };

function identityError(
	code: string,
	message: string,
	param?: string,
): IdentityError {
	return Object.assign(new Error(message), {
		code,
		...(param ? { param } : {}),
	});
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export interface PairwiseReadToken {
	readonly client_id?: unknown;
	readonly grant?: {
		readonly source?: { readonly id?: unknown } | null;
		readonly streams?:
			| readonly {
					readonly instance_ids?: readonly unknown[] | null;
					readonly name?: unknown;
			  }[]
			| null;
	} | null;
	readonly pdpp_instance_bindings?: unknown;
	readonly subject_id?: unknown;
}

export interface PairwiseReadMap {
	readonly bindings: readonly PairwiseInstanceBinding[];
	readonly byHandle: ReadonlyMap<string, string>;
	readonly byInternalId: ReadonlyMap<string, string>;
	readonly sourceId: string;
	readonly stream: string;
}

/**
 * Handle invariant: the handle derives from the app's sector, the issuer, the subject, the instance and the
 * source, not from the grant. It is unlinkable across apps. Two grants from the same app to the same source give
 * the same handle for the same instance, whatever their scope; the current grant decides only which instances
 * may be selected.
 *
 * Validate the complete authenticated client context before resolving a request selector. The grant names the
 * stored instances it authorizes; `pdpp_instance_bindings` must cover exactly those and is the only source of the
 * handle an app sees for each.
 */
export function pairwiseClientReadMap(
	token: PairwiseReadToken,
	sourceId: string,
	streamName: string,
): PairwiseReadMap {
	const grant = token?.grant;
	if (
		!nonEmpty(token?.client_id) ||
		!nonEmpty(token.subject_id) ||
		!grant ||
		!Array.isArray(grant.streams) ||
		!nonEmpty(grant.source?.id) ||
		grant.source.id !== sourceId
	) {
		throw identityError(
			"grant_invalid",
			"Authenticated client grant context is invalid",
		);
	}

	const streamNames = new Set<string>();
	const expected = new Set<string>();
	for (const stream of grant.streams) {
		if (
			!stream ||
			!nonEmpty(stream.name) ||
			streamNames.has(stream.name) ||
			!Array.isArray(stream.instance_ids) ||
			stream.instance_ids.length === 0
		) {
			throw identityError(
				"grant_invalid",
				"Authenticated client grant streams are invalid",
			);
		}
		streamNames.add(stream.name);
		const storedIds = new Set<string>();
		for (const storedId of stream.instance_ids) {
			if (!nonEmpty(storedId) || storedIds.has(storedId)) {
				throw identityError(
					"grant_invalid",
					"Authenticated client grant instances are invalid",
				);
			}
			storedIds.add(storedId);
			expected.add(JSON.stringify([sourceId, stream.name, storedId]));
		}
	}
	const target = grant.streams.find((stream) => stream.name === streamName);
	if (!target || !Array.isArray(target.instance_ids)) {
		throw identityError(
			"grant_invalid",
			"Requested stream is outside the authenticated grant",
		);
	}

	let bindings: ValidatedPairwiseInstanceBindings;
	try {
		if (!Array.isArray(token.pdpp_instance_bindings))
			throw new Error("missing bindings");
		bindings = validatePairwiseInstanceBindings(
			token.pdpp_instance_bindings as PairwiseInstanceBinding[],
		);
	} catch {
		throw identityError(
			"grant_invalid",
			"Authenticated client instance bindings are invalid",
		);
	}
	if (
		bindings.length !== expected.size ||
		bindings.some(
			(binding) =>
				Object.hasOwn(binding, "grant_id") ||
				!binding.stream ||
				!expected.has(
					JSON.stringify([
						binding.source_id,
						binding.stream,
						binding.rs_instance,
					]),
				),
		)
	) {
		throw identityError(
			"grant_invalid",
			"Authenticated client bindings do not exactly cover the grant",
		);
	}

	const byHandle = new Map<string, string>();
	const byInternalId = new Map<string, string>();
	for (const binding of bindings) {
		if (binding.stream !== streamName) continue;
		byHandle.set(binding.instance_id, binding.rs_instance);
		byInternalId.set(binding.rs_instance, binding.instance_id);
	}
	return { bindings, byHandle, byInternalId, sourceId, stream: streamName };
}

const OWNER_KEYS = "instance_id,rs_instance,source_id";

/** Validate the full authenticated owner binding set; unbound stored instances stay outside this map. */
export function pairwiseOwnerReadMap(
	token: PairwiseReadToken,
): PairwiseReadMap {
	let bindings: ValidatedPairwiseInstanceBindings;
	try {
		const raw = token?.pdpp_instance_bindings;
		if (!Array.isArray(raw)) throw new Error("missing owner bindings");
		for (const candidate of raw) {
			if (
				!candidate ||
				typeof candidate !== "object" ||
				Array.isArray(candidate) ||
				Object.keys(candidate).sort().join(",") !== OWNER_KEYS
			) {
				throw new Error("invalid owner binding shape");
			}
		}
		bindings = validatePairwiseInstanceBindings(
			raw as PairwiseInstanceBinding[],
		);
	} catch {
		throw identityError(
			"grant_invalid",
			"Authenticated owner instance bindings are invalid",
		);
	}
	const byHandle = new Map<string, string>();
	const byInternalId = new Map<string, string>();
	for (const binding of bindings) {
		byHandle.set(binding.instance_id, binding.rs_instance);
		byInternalId.set(binding.rs_instance, binding.instance_id);
	}
	return { bindings, byHandle, byInternalId, sourceId: "*", stream: "*" };
}
