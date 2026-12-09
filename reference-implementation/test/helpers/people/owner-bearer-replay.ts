// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the owner-bearer replay makes of one answer.
 *
 * The generic replay (generic-replay.ts) sends each route as person B against A's things. That pass presents B's
 * console session, or the app, collector or console-bearer credential the route's request names. It never presents
 * the owner-kind bearer that a command-line sign-in issues (`Person.ownerToken`), which every member holds. This pass
 * sends the same requests, built the same way, with that bearer, and `judge` (the generic replay's own verdict) reads
 * the same evidence: A's markers in B's answer, A's row hashes before and after, and B's answer for A's id against
 * its answer for an id that names nothing.
 *
 * A route that takes only a console session cookie answers a bearer 401. That is the right refusal, not a gap.
 * A finding is an answer that exposes or changes A's data.
 */

import { type Judgement, type Observation, type RouteClass, judge } from "./generic-replay.ts";

export type FindingKind = "content" | "existence" | "write";

export const FINDING_KINDS: readonly FindingKind[] = ["content", "existence", "write"];

export type BearerOutcome =
	/** 401, 403 or 404, with nothing of A's in the answer and no change to A's rows. */
	| { outcome: "refused"; status: number }
	/** 2xx; A's own control shows the route holds A's things, and B's answer holds none of them and changed nothing. */
	| { outcome: "scoped"; status: number }
	/** As scoped, but the replay compared only part of the answer (some answer paths are not pinned), so it is pinned by name. */
	| { outcome: "partial"; status: number }
	/** 2xx; nothing of A's in B's answer and no change, but A's own control saw none of A's things either, so empty proves little. */
	| { detail: string; outcome: "empty"; status: number }
	/** The request failed before it read anything about A (400, 409, a server error) or could not be observed. Not a finding, not proof. */
	| { detail: string; outcome: "inconclusive" }
	| { detail: string; kind: FindingKind; outcome: "finding" };

const ok = (status: number | "error") => typeof status === "number" && status >= 200 && status < 300;

/** What kind of exposure a leak is: a change to A's state, A's things in an answer, or only that A's object exists. */
export function findingKind(seen: Observation, judged: Extract<Judgement, { kind: "leak" }>): FindingKind {
	if ((seen.changedRows?.length ?? 0) > 0 || seen.changedA) return "write";
	if (seen.leaked.length > 0 || seen.ownSawB.length > 0 || seen.anonLeaked.length > 0) return "content";
	if (seen.exactWrong) return "content";
	// A member answered 2xx on a route only the admin may use: it did what the admin does, with no marker to name.
	if (/^member B not refused/.test(judged.detail)) return "content";
	return "existence";
}

export function classifyBearerAnswer(cls: RouteClass, key: string, seen: Observation): BearerOutcome {
	const judged = judge(cls, key, seen);
	if (judged.kind === "leak") return { detail: judged.detail, kind: findingKind(seen, judged), outcome: "finding" };
	if (seen.differsFromUnknown === true)
		return {
			detail: `the answer for A's id (${seen.status}) differs from the answer for an id that names nothing (${seen.unknownStatus ?? "none"})`,
			kind: "existence",
			outcome: "finding",
		};
	// A leg that did not run proves nothing about its own claim: never a refusal, never clean.
	if (seen.observed === false || (seen.unobservedLegs?.length ?? 0) > 0)
		return { detail: `not observed: ${seen.unobservedLegs?.join(", ") ?? "the request failed in transport"}`, outcome: "inconclusive" };
	if (typeof seen.status === "number" && (seen.status === 401 || seen.status === 403 || seen.status === 404))
		return { outcome: "refused", status: seen.status };
	if (judged.kind === "green") return { outcome: "scoped", status: seen.status as number };
	if (judged.kind === "partial") return { outcome: "partial", status: seen.status as number };
	if (ok(seen.status))
		return { detail: judged.kind === "undriven" ? judged.detail : "no answer to judge", outcome: "empty", status: seen.status as number };
	return {
		detail: judged.kind === "undriven" ? judged.detail : `answered ${seen.status}`,
		outcome: "inconclusive",
	};
}

/** The one sentence a finding needs: the request, and what leaked or changed. Written by hand into the fixture. */
export interface ExpectedFinding {
	evidence: string;
	kind: FindingKind;
}
