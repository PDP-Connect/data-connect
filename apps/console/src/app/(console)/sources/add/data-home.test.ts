// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { dataHome, savesDataLine } from "./data-home.ts";

test("the desktop app says the copy lives on this computer", () => {
	const home = dataHome({ PDPP_MANAGED_DESKTOP_HOST: "1" });
	assert.equal(home, "desktop");
	assert.equal(
		savesDataLine("Steam", home),
		"This saves your Steam data on this computer.",
	);
});

test("a self-hosted server says the copy lives on the server", () => {
	const home = dataHome({});
	assert.equal(home, "server");
	assert.equal(
		savesDataLine("Steam", home),
		"This saves your Steam data on your server.",
	);
});
