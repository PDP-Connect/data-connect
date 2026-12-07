// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One formatter owns the `WWW-Authenticate: Bearer` challenge (RFC 6750 §3,
// RFC 9728 §5.1). Before it, the gate in server/index.ts, the hosted MCP route
// and server/auth-middleware.ts each built the header by hand, and the copies
// disagreed on parameter order and on the no-metadata case.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { requireToken } from "../server/auth-middleware.ts";
import * as metadata from "../server/metadata.ts";

// Read through the namespace so a missing export fails an assertion, not module linking.
const bearerChallengeHeader = (
	url: string | null,
	options: { tokenRejected: boolean },
): string | undefined =>
	(
		metadata as unknown as {
			bearerChallengeHeader?: (
				url: string | null,
				options: { tokenRejected: boolean },
			) => string;
		}
	).bearerChallengeHeader?.(url, options);

const METADATA_URL =
	"https://pdpp.example/.well-known/oauth-protected-resource/mcp";
const serverDir = fileURLToPath(new URL("../server/", import.meta.url));

function fakeResponse(metadataUrl?: string) {
	const headers: Record<string, string> = {};
	const res = {
		getHeader: (name: string) => headers[name],
		json: () => undefined,
		locals: metadataUrl ? { protectedResourceMetadataUrl: metadataUrl } : {},
		setHeader: (name: string, value: string) => {
			headers[name] = value;
		},
		status: () => res,
	};
	return { headers, res };
}

async function challengeForMissingBearer(
	metadataUrl?: string,
): Promise<string | undefined> {
	const { headers, res } = fakeResponse(metadataUrl);
	await requireToken(
		{ headers: {}, method: "GET", path: "/v1/streams", query: {} },
		res,
		() => undefined,
	);
	return headers["WWW-Authenticate"];
}

test("the formatter names the metadata document first, then the rejected-token error", () => {
	assert.equal(
		bearerChallengeHeader(METADATA_URL, { tokenRejected: false }),
		`Bearer resource_metadata="${METADATA_URL}"`,
	);
	assert.equal(
		bearerChallengeHeader(METADATA_URL, { tokenRejected: true }),
		`Bearer resource_metadata="${METADATA_URL}", error="invalid_token"`,
	);
});

test("the formatter escapes quotes and backslashes and never invents a metadata URL", () => {
	assert.equal(
		bearerChallengeHeader('https://pdpp.example/a"b\\c', {
			tokenRejected: false,
		}),
		'Bearer resource_metadata="https://pdpp.example/a\\"b\\\\c"',
	);
	assert.equal(bearerChallengeHeader(null, { tokenRejected: false }), "Bearer");
	assert.equal(
		bearerChallengeHeader(null, { tokenRejected: true }),
		'Bearer error="invalid_token"',
	);
});

test("the auth middleware challenges a missing bearer exactly as the resource server gate does", async () => {
	assert.equal(
		await challengeForMissingBearer(METADATA_URL),
		`Bearer resource_metadata="${METADATA_URL}"`,
	);
	assert.equal(await challengeForMissingBearer(), "Bearer");
});

test("no server module but the formatter spells out the invalid_token challenge", () => {
	const holders: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(path);
			} else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
				if (readFileSync(path, "utf8").includes('error="invalid_token"')) {
					holders.push(path.slice(serverDir.length));
				}
			}
		}
	};
	walk(serverDir);
	assert.deepEqual(holders, ["metadata.ts"]);
});
