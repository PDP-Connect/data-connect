// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The same wire and storage spelling for an ordered compound key. */
export function encodeKey(key: unknown): string {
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
