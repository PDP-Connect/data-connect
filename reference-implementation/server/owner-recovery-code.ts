// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person's recovery code: the one way back in when they forget their
 * password. 20 characters from a 32-letter alphabet (100 bits), shown in
 * groups of four. Only the SHA-256 of the normalised code is stored, so the
 * code cannot be read back; it is shown once and replaced each time it is used.
 */

import { createHash, randomInt } from "node:crypto";

// No 0/O/1/I: a code read off a screen or paper survives being retyped.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 20;

export function generateRecoveryCode(): string {
	const characters = Array.from(
		{ length: CODE_LENGTH },
		() => ALPHABET[randomInt(ALPHABET.length)],
	);
	return (characters.join("").match(/.{4}/gu) ?? []).join("-");
}

/** Upper-case and drop spaces and dashes, so how it was typed does not matter. */
function normalise(code: string): string {
	return code.toUpperCase().replace(/[^A-Z0-9]/gu, "");
}

export function hashRecoveryCode(code: string): string {
	return createHash("sha256").update(normalise(code)).digest("hex");
}
