// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createSHA256 } from "hash-wasm";

async function createStreamHash() {
	try {
		return await createSHA256();
	} catch {
		// Browsers can disable WebAssembly. Choose the JS verifier before reading any bytes.
		const hash = sha256.create();
		return {
			update: (chunk: Uint8Array) => hash.update(chunk),
			digest: () => bytesToHex(hash.digest()),
		};
	}
}

/** Hashes a byte stream, reporting bytes read so far. */
export async function sha256OfStream(
	stream: ReadableStream<Uint8Array>,
	onProgress?: (bytes: number) => void,
	signal?: AbortSignal,
): Promise<{ bytes: number; sha256: string }> {
	const hash = await createStreamHash();
	let bytes = 0;
	const reader = stream.getReader();
	try {
		for (;;) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			if (done) {
				break;
			}
			hash.update(value);
			bytes += value.length;
			onProgress?.(bytes);
		}
	} finally {
		reader.releaseLock();
	}
	return { bytes, sha256: hash.digest() };
}
