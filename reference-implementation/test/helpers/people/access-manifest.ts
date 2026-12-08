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
	/**
	 * An admin route whose refusal people-admin-gate.test.ts replays with a member's credential:
	 * `bearer` for a route the console reads with its owner bearer, `session` for one it changes with the cookie session.
	 */
	adminGate?: "bearer" | "session";
	/** A wildcard proxy's upstream: listener and path prefix whose routes have their own entries. */
	upstream?: string;
	/**
	 * A console page, handler or action that forwards the caller's own session cookie to authorization-server
	 * routes. console-session-forward-map.json lists the routes; each has its own entry, and the entry's result
	 * follows from theirs and from the cookie check in console-reach.ts.
	 */
	forwardsSession?: true;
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
			/**
			 * Paths of the answer the replay could not pin to the seed and so does not compare. A route that lists any is
			 * partly verified: green for the rest of the answer, and for these paths only unproven.
			 */
			partial?: string[];
			status?: number;
			/** A two-person test that also proves it: a file under test/ and a test name in that file. */
			test?: { file: string; name: string };
			/**
			 * The replay request names no id of A's, so there is no unknown-id twin. Says why a 2xx with no
			 * change to A's rows still shows isolation: what the route acts on, and why nothing of A's can be named.
			 */
			noTwin?: string;
	  }
	| {
			code: CannotDriveCode;
			reason: string;
			result: "cannot_drive";
			/**
			 * A `protocol_credential` entry names the key that carries the person (for example the code's hash,
			 * with the person bound at consent) and the test or tests that show a second person's artifact
			 * cannot reach the first person's rows.
			 */
			keyedBy?: string;
			/** `asserts`: text that an `assert.*` call in the named test holds, which states the binding `keyedBy` names. */
			proof?: { asserts: string[]; file: string; name: string }[];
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
