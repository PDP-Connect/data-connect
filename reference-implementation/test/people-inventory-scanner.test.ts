// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The scanners behind the People route inventory, each run on a small source
 * that holds one way of writing a route, action or job that an earlier version
 * missed. If a scanner stops seeing one of these, a route written that way
 * would no longer need a manifest entry.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	consoleRouteMethods,
	exportedNames,
	inlineServerActionNames,
	intervalJobNames,
} from "./helpers/people/inventory.ts";

test("route methods are found however the module exports them", () => {
	assert.deepEqual(
		consoleRouteMethods(
			`export const GET = (r: Request) => go(r);\nexport const POST = GET;\nexport const PUT = GET;`,
		),
		["GET", "POST", "PUT"],
		"aliased `export const X = GET`",
	);
	assert.deepEqual(
		consoleRouteMethods(`function h() {}\nexport { h as DELETE, h as PATCH };`),
		["PATCH", "DELETE"],
		"`export { local as METHOD }`",
	);
	assert.deepEqual(
		consoleRouteMethods(`export const { GET, POST } = makeHandlers();`),
		["GET", "POST"],
		"destructured export",
	);
	assert.deepEqual(
		consoleRouteMethods(`export { GET, POST } from "./handlers.ts";`),
		["GET", "POST"],
		"re-export from another module",
	);
	assert.deepEqual(
		consoleRouteMethods(
			`export async function GET() {}\n// export function DELETE() {}`,
		),
		["GET"],
		"a commented-out export is not a route",
	);
});

test("an `export *` fails loudly instead of hiding routes", () => {
	assert.throws(() => exportedNames(`export * from "./all.ts";`), /export \*/);
});

test("server actions are found inside a function body as well as at file level", () => {
	assert.deepEqual(
		inlineServerActionNames(
			`export default async function Page() {\n  async function accept(d: string): Promise<string> {\n    "use server";\n    return d;\n  }\n  const reject = async () => {\n    "use server";\n  };\n  async function notAnAction() { return 1; }\n}`,
		),
		["accept", "reject"],
	);
	assert.deepEqual(
		exportedNames(`"use server";\nasync function a() {}\nexport { a as renamed };`),
		["renamed"],
		"a renamed export of a file-level action",
	);
});

test("every setInterval is its own job", () => {
	assert.deepEqual(
		intervalJobNames(
			`const sweep = setInterval(() => {}, 5);\nthis.tick = setInterval(() => {}, 5);\nfunction start() { setInterval(() => {}, 5); }\nfunction start2() { setInterval(() => {}, 5); setInterval(() => {}, 9); }`,
		),
		["sweep", "tick", "start", "start2", "start2-2"],
	);
	assert.deepEqual(
		intervalJobNames(`// setInterval(x)\n/* setInterval(y) */\nsetInterval(z, 1)`),
		["at-1"],
		"comments are not jobs",
	);
});
