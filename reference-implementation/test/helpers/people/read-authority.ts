// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A real `ReadAuthority` for tests that need one without a database: the
 * request is shaped for the reader kind and goes through `resolveReadAuthority`
 * with a person store that knows every subject as active. Casting to the type
 * would not work: the cache key and `ownDataOwner` refuse an object this
 * function did not make.
 */

import {
	type ReadAuthority,
	type ReaderKind,
	resolveReadAuthority,
} from "../../../server/read-authority.ts";

const activePeople = {
	findBySubject: async (subjectId: string) =>
		({ isAdmin: false, removedAt: null, subjectId }) as never,
};

export async function mintReadAuthority(
	kind: ReaderKind,
	subjectId: string,
): Promise<ReadAuthority> {
	const deps = {
		people: activePeople,
		readSession: async (req: { headers: Record<string, unknown> }) =>
			req.headers.cookie === "session" ? { sub: subjectId } : null,
	};
	const answer =
		kind === "background_job"
			? await resolveReadAuthority(deps, {
					connectionOwnerSubjectId: subjectId,
					source: "background",
				})
			: await resolveReadAuthority(deps, {
					purpose: "person_data",
					req: {
						headers: kind === "person_session" ? { cookie: "session" } : {},
						...(kind === "person_token"
							? {
									tokenInfo: {
										pdpp_token_kind: "owner",
										subject_id: subjectId,
									},
								}
							: {}),
						...(kind === "app_approval"
							? {
									tokenInfo: {
										pdpp_token_kind: "client",
										subject_id: subjectId,
									},
								}
							: {}),
						...(kind === "collector"
							? { deviceExporter: { ownerSubjectId: subjectId } }
							: {}),
					},
					source: "request",
				});
	if (!answer.ok) throw new Error(`could not make a ${kind} authority`);
	return answer.authority;
}
