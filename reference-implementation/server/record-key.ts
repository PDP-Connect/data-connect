// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The one storage spelling of a record key: a key of one part is that part, however it was sent. */
export function encodeKey(key: unknown): string {
	if (Array.isArray(key) && key.length === 1 && typeof key[0] === "string") {
		return key[0];
	}
	return Array.isArray(key) ? JSON.stringify(key) : String(key);
}

export function isCanonicalCompoundKey(text: string, parts: number): boolean {
	try {
		const values: unknown = JSON.parse(text);
		return (
			Array.isArray(values) &&
			values.length === parts &&
			values.every((value) => typeof value === "string" && value.length > 0) &&
			encodeKey(values) === text
		);
	} catch {
		return false;
	}
}
