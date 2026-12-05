// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The people access manifest: its entry types and loader, shared by the manifest and replay tests. */

import { readFileSync } from "node:fs";

import type { CannotDriveCode, RouteClass } from "./generic-replay.ts";

export type { RouteClass };

export type Entry = {
	class: RouteClass;
	/**
	 * How a server route reaches the read authority function (server/read-authority.ts).
	 * `function`: its middleware chain includes it, checked against the route table.
	 * `pending:S2` or `pending:S3`: it does not yet; the named slice converts it.
	 */
	readAuthority?: "function" | "pending:S2" | "pending:S3";
	/** A wildcard proxy's upstream: listener and path prefix whose routes have their own entries. */
	upstream?: string;
	kind?: string;
	evidence?: string;
} & (
	| {
			note?: string;
			result: "refused";
			status: number;
			/** B's answer for A's real id differs from its answer for an id that names nothing. */
			existence?: "discloses";
	  }
	| { reason: string; result: "not_applicable"; status?: number }
	| {
			/**
			 * Covered by the one shared sign-in proof, not driven itself: the entry reaches the
			 * owner bearer and no other server path, and the proof observed that B's bearer reads
			 * B's records and not A's (console-reach.ts `judgeSeam`).
			 */
			reason: string;
			result: "sign_in_proof";
	  }
	| {
			note: string;
			result: "known_red";
			slice: string;
			/** The store or table the route reads. */
			reads: string;
	  }
	| {
			/** What B gets: only B's own answer. */
			reason: string;
			result: "green_guard";
			status?: number;
			/** A two-person test that also proves it: a file under test/ and a test name in that file. */
			test?: { file: string; name: string };
	  }
	| {
			code: CannotDriveCode;
			reason: string;
			result: "cannot_drive";
	  }
	| { question: string; result: "needs_decision" }
	| { exposes: string; result: "conflict" }
);

export interface Manifest {
	entries: Record<string, Entry>;
	jobKinds: string[];
}

export function loadManifest(): Manifest {
	return JSON.parse(
		readFileSync(
			new URL("../../fixtures/people/access-manifest.json", import.meta.url),
			"utf8",
		),
	) as Manifest;
}
