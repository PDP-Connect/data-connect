// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import {
	closeSync,
	openSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { PersonRecord } from "./stores/people-store.ts";

/** The desktop parent owns the private directory and keeps it across child restarts. */
export function writeDesktopStartupIdentity(
	path: string,
	owner: Pick<PersonRecord, "signInName" | "pausedAt" | "removedAt">,
): void {
	if (!isAbsolute(path) || basename(path) !== "identity.json") {
		throw new Error(
			"Desktop startup identity requires an absolute path to identity.json.",
		);
	}

	const temporary = `${path}.${randomUUID()}.tmp`;
	const file = openSync(temporary, "wx", 0o600);
	try {
		try {
			writeFileSync(
				file,
				JSON.stringify({
					installOwnerSignInName: owner.signInName,
					installOwnerSignInUnavailable:
						owner.pausedAt !== null || owner.removedAt !== null,
				}),
			);
		} finally {
			closeSync(file);
		}
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}
