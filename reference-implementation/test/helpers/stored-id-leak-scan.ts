// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scan a whole reply (body and headers) for a stored instance id, in every form a server could emit it: raw, in
 * a JSON string, and percent-encoded one to five levels deep. Also flags any `cin_` token, so an id the test did
 * not think to list still fails. Cursors and other opaque strings are decoded as base64 or base64url (and a
 * `pdc_` registry token is only a handle to server-side state), so an id hidden inside one is found. Returns one line per leak; an empty list is the pass.
 */
export function findStoredIdLeaks(reply: { text: string; headers: string }, storedIds: readonly string[]): string[] {
	const leaks: string[] = [];
	for (const [where, text] of [
		["body", reply.text],
		["headers", reply.headers],
	] as const) {
		let form = text;
		for (let round = 0; round <= 5; round++) {
			for (const id of storedIds) if (form.includes(id)) leaks.push(`${where} (decode round ${round}) holds ${id}`);
			const token = /\bcin_[A-Za-z0-9_-]+/.exec(form);
			if (token) leaks.push(`${where} (decode round ${round}) holds a stored-id token ${token[0]}`);
			const next = form.replace(/%([0-9a-f]{2})/giu, (_escape, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
			if (next === form) break;
			form = next;
		}
	}
	for (const [where, text] of [
		["body", reply.text],
		["headers", reply.headers],
	] as const) {
		for (const candidate of text.match(/[A-Za-z0-9+/_=-]{16,}/g) ?? []) {
			const decoded = Buffer.from(candidate.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
			for (const id of storedIds) if (decoded.includes(id)) leaks.push(`${where}: an encoded string holds ${id}`);
			const token = /\bcin_[A-Za-z0-9_-]+/.exec(decoded);
			if (token) leaks.push(`${where}: an encoded string holds a stored-id token ${token[0]}`);
		}
	}
	return [...new Set(leaks)];
}
