// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The one storage spelling of the key of a record that is stored or deleted: a key of one part is that part, however it was sent. */
export function encodeKey(key: unknown): string {
	return Array.isArray(key) && key.length === 1 && typeof key[0] === "string" ? key[0] : namedKey(key);
}

/** The key that a reference or a grant names, exactly as it is written there: a list of one part is not a key of one part. */
export function namedKey(key: unknown): string {
	return Array.isArray(key) ? JSON.stringify(key) : String(key);
}

export function isCanonicalCompoundKey(text: string, parts: number): boolean {
	try {
		const values: unknown = JSON.parse(text);
		return (
			Array.isArray(values) &&
			values.length === parts &&
			values.every((value) => typeof value === "string" && value.length > 0) &&
			namedKey(values) === text
		);
	} catch {
		return false;
	}
}
